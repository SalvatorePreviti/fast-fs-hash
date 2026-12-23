# fast-fs-hash — Native addon build configuration
#
# Uses cmake-js for Node.js addon compilation.
#
# xxHash (v0.8.4, header-only): included via XXH_INLINE_ALL — all functions
# are static inline, no compiled library needed. On x86_64, separate binaries
# are built per ISA level (SSE2/AVX2/AVX-512) with the appropriate -march flag,
# so the compiler auto-vectorizes using the target's SIMD instructions.
# ARM64 uses NEON (always available on AArch64), single binary.
#
# LZ4 (v1.11.1, single-file embed): lz4.c is compiled directly into each
# addon target. No separate static library.
#
# Build:
#   npm run build:native
#   npm run build:native:release

cmake_minimum_required(VERSION 3.15)
project(fast_fs_hash LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_C_STANDARD 11)
set(CMAKE_C_STANDARD_REQUIRED ON)
set(CMAKE_POSITION_INDEPENDENT_CODE ON)
# build/compile_commands.json is the database clangd reads (.clangd at the repo root).
set(CMAKE_EXPORT_COMPILE_COMMANDS ON)

# Native C++ source directory
set(NATIVE_SRC_DIR ${CMAKE_CURRENT_SOURCE_DIR}/packages/fast-fs-hash/src/native)

# - xxHash (v0.8.4, header-only via XXH_INLINE_ALL)
#
# XXH_INLINE_ALL in includes.h makes all xxHash functions static inline —
# no compiled library needed, just the include path.

include_directories("${CMAKE_CURRENT_SOURCE_DIR}/deps/xxHash")

# - LZ4 (v1.11.1, single-file embed from deps/lz4)
#
# Compiled directly into each addon target. No SIMD intrinsics — LZ4
# relies on compiler auto-vectorization of tight memcpy-based wildcopy
# loops. LZ4_FAST_DEC_LOOP is auto-enabled on x86_64 and aarch64.
# BSD 2-Clause licensed.

set(LZ4_SRC "${CMAKE_CURRENT_SOURCE_DIR}/deps/lz4/lz4.c")
include_directories("${CMAKE_CURRENT_SOURCE_DIR}/deps/lz4")

# - wildmatch (BSD, single-file embed from deps/wildmatch)
#
# git/rsync-style `**`/globstar pattern matcher for watcher ignore globs.
# Compiled directly into each addon target (like lz4.c). Pure C string
# matching, no syscalls — identical semantics on every OS. BSD 3-Clause.

set(WILDMATCH_SRC "${CMAKE_CURRENT_SOURCE_DIR}/deps/wildmatch/wildmatch.c")
include_directories("${CMAKE_CURRENT_SOURCE_DIR}/deps/wildmatch")

# - libdeflate (v1.27, zlib alone, from deps/libdeflate)
#
# Inflates and deflates git's objects. It picks its SIMD paths at run time. MIT licensed.

set(LIBDEFLATE_DIR "${CMAKE_CURRENT_SOURCE_DIR}/deps/libdeflate")
set(LIBDEFLATE_SRC
    "${LIBDEFLATE_DIR}/lib/adler32.c"
    "${LIBDEFLATE_DIR}/lib/arm/cpu_features.c"
    "${LIBDEFLATE_DIR}/lib/deflate_compress.c"
    "${LIBDEFLATE_DIR}/lib/deflate_decompress.c"
    "${LIBDEFLATE_DIR}/lib/utils.c"
    "${LIBDEFLATE_DIR}/lib/x86/cpu_features.c"
    "${LIBDEFLATE_DIR}/lib/zlib_compress.c"
    "${LIBDEFLATE_DIR}/lib/zlib_decompress.c"
)
include_directories("${LIBDEFLATE_DIR}")

# Determine actual TARGET architecture
#
# CMAKE_SYSTEM_PROCESSOR reports the HOST architecture on Windows when
# cross-compiling with Visual Studio generators (e.g. building ARM64 on an
# x86_64 host: CMAKE_SYSTEM_PROCESSOR="AMD64" but -A ARM64).
# CMAKE_GENERATOR_PLATFORM is set to the -A value and IS the correct
# target architecture for MSVC.  On Makefile/Ninja generators (Linux/Mac)
# it is empty and CMAKE_SYSTEM_PROCESSOR is correct.
#
# On macOS, cmake-js --arch x64 sets CMAKE_OSX_ARCHITECTURES=x86_64
# but leaves CMAKE_SYSTEM_PROCESSOR as the host arch (arm64).
# We check CMAKE_OSX_ARCHITECTURES first for macOS cross-compilation.
if(CMAKE_GENERATOR_PLATFORM)
    set(FSH_TARGET_ARCH "${CMAKE_GENERATOR_PLATFORM}")
elseif(CMAKE_OSX_ARCHITECTURES)
    set(FSH_TARGET_ARCH "${CMAKE_OSX_ARCHITECTURES}")
else()
    set(FSH_TARGET_ARCH "${CMAKE_SYSTEM_PROCESSOR}")
endif()
message(STATUS "Target architecture: ${FSH_TARGET_ARCH}")

# ccache, where installed, its folder writable and no launcher named by the caller, for this machine's own architecture:
# the base folder makes another checkout's release compile a hit, the check a new compiler behind macOS's cc a miss.
set(FSH_LTO_CACHE_DIR "")
if(NOT WIN32 AND FSH_TARGET_ARCH STREQUAL CMAKE_HOST_SYSTEM_PROCESSOR
   AND NOT CMAKE_C_COMPILER_LAUNCHER AND NOT CMAKE_CXX_COMPILER_LAUNCHER)
    find_program(CCACHE ccache)
    execute_process(COMMAND "${CCACHE}" -p OUTPUT_VARIABLE FSH_CCACHE_CONFIG ERROR_QUIET)
    if(FSH_CCACHE_CONFIG MATCHES "\\) cache_dir = ([^\n]+)")
        set(FSH_LTO_CACHE_DIR "${CMAKE_MATCH_1}/thinlto")
        # ccache fails the compile, and ld the link, that cannot write there.
        execute_process(
            COMMAND sh -c "mkdir -p \"$1\" && rm \"$(mktemp \"$1/XXXXXX\")\"" sh "${FSH_LTO_CACHE_DIR}"
            RESULT_VARIABLE FSH_CACHE_CLOSED
            ERROR_QUIET
        )
        if(FSH_CACHE_CLOSED)
            set(FSH_LTO_CACHE_DIR "")
        else()
            set(CMAKE_C_COMPILER_LAUNCHER "${CMAKE_COMMAND}" -E env "CCACHE_BASEDIR=${CMAKE_SOURCE_DIR}")
            if(FSH_CCACHE_CONFIG MATCHES "\\(default\\) compiler_check")
                list(APPEND CMAKE_C_COMPILER_LAUNCHER "CCACHE_COMPILERCHECK=%compiler% -v")
            endif()
            list(APPEND CMAKE_C_COMPILER_LAUNCHER "${CCACHE}")
            set(CMAKE_CXX_COMPILER_LAUNCHER ${CMAKE_C_COMPILER_LAUNCHER})
        endif()
    endif()
endif()

# - Node.js / N-API headers

# cmake-js sets these variables automatically:
#   CMAKE_JS_INC  — Node.js + N-API include dirs
#   CMAKE_JS_LIB  — Link libraries (Windows only)
#   CMAKE_JS_SRC  — Source files to compile (Windows delay-load hook)

include_directories(${CMAKE_JS_INC})

# node-addon-api, where npm hoists it. Named by the checkout, not by node's require(), which follows links: ccache would
# miss in a checkout whose node_modules are links, as the real path is outside its base folder.
set(NODE_ADDON_API_DIR "${CMAKE_SOURCE_DIR}/node_modules/node-addon-api")
if(NOT EXISTS "${NODE_ADDON_API_DIR}/napi.h")
    message(FATAL_ERROR "node-addon-api is not in ${NODE_ADDON_API_DIR}: run npm ci")
endif()
include_directories("${NODE_ADDON_API_DIR}")

# Native C++ headers
include_directories(${NATIVE_SRC_DIR})
# fsh_build_id.h: the native sources' hash scripts/build-native.js writes, checked against the dist's at load.
include_directories("${CMAKE_BINARY_DIR}/generated")

# Addon build function
# Creates a .node shared library target with the given suffix and arch flags.
# On x64, called 3 times (baseline, avx2, avx512). On other archs, called once.

function(fsh_add_addon SUFFIX ARCH_FLAGS)
    set(TARGET_NAME "${PROJECT_NAME}${SUFFIX}")

    add_library(${TARGET_NAME} SHARED
        ${NATIVE_SRC_DIR}/binding.cpp
        ${LZ4_SRC}
        ${WILDMATCH_SRC}
        ${LIBDEFLATE_SRC}
        ${CMAKE_JS_SRC}
    )

    target_compile_definitions(${TARGET_NAME} PRIVATE
        NAPI_DISABLE_CPP_EXCEPTIONS
        # A worker terminating refuses JS while its loop still runs our callbacks: a throw that
        # cannot be thrown then is dropped instead of aborting the process.
        NODE_API_SWALLOW_UNTHROWABLE_EXCEPTIONS
        # External strings (node_api_create_external_string_*) are N-API 10, and node refuses to load
        # an addon asking for more than it implements — so this IS the package's node floor, 22.14+.
        NAPI_VERSION=10
        # Hide LZ4 symbols — override LZ4's default visibility("default") so
        # the linker can dead-strip unused functions (we only use compress_default,
        # compress_fast, decompress_safe, compressBound).
        LZ4LIB_VISIBILITY=
        # Disable LZ4 stream allocation functions (createStream, freeStream, etc.)
        # — we never use them and they pull in malloc/free wrappers.
        LZ4_STATIC_LINKING_ONLY_DISABLE_MEMORY_ALLOCATION
    )
    target_link_libraries(${TARGET_NAME} PRIVATE ${CMAKE_JS_LIB})

    # macOS FSEvents watcher backend needs CoreServices (+ CoreFoundation); the git readers compose names through the
    # system's iconv, as git does (node has it loaded already).
    if(APPLE)
        target_link_libraries(${TARGET_NAME} PRIVATE
            "-framework CoreServices"
            "-framework CoreFoundation"
            iconv
        )
    endif()

    set_target_properties(${TARGET_NAME} PROPERTIES
        PREFIX ""
        SUFFIX ".node"
    )

    # Apply arch-specific compile flags to this target
    if(ARCH_FLAGS)
        target_compile_options(${TARGET_NAME} PRIVATE ${ARCH_FLAGS})
    endif()
endfunction()

# Create addon targets

if(FSH_TARGET_ARCH MATCHES "x86_64|AMD64|amd64|x64" AND NOT MSVC)
    # x64 GCC/Clang: 3 variants with increasing ISA levels
    fsh_add_addon(""       "")                    # baseline (SSE2)
    fsh_add_addon("_avx2"  "-march=x86-64-v3")   # AVX2 + FMA + BMI
    fsh_add_addon("_avx512" "-march=x86-64-v4")   # AVX-512
elseif(FSH_TARGET_ARCH MATCHES "x86_64|AMD64|amd64|x64" AND MSVC)
    # MSVC x64: 3 variants using /arch flags
    fsh_add_addon(""       "")                    # baseline (SSE2)
    fsh_add_addon("_avx2"  "/arch:AVX2")          # AVX2
    fsh_add_addon("_avx512" "/arch:AVX512")       # AVX-512
else()
    # ARM64 / other: single binary
    fsh_add_addon(""       "")
endif()

# High-performance build configuration
#
# Optimization flags applied to all addon targets.

include(CheckCXXCompilerFlag)
include(CheckCCompilerFlag)

# Collect all addon target names for bulk flag application
set(FSH_ALL_ADDON_TARGETS)
if(FSH_TARGET_ARCH MATCHES "x86_64|AMD64|amd64|x64")
    list(APPEND FSH_ALL_ADDON_TARGETS ${PROJECT_NAME} ${PROJECT_NAME}_avx2 ${PROJECT_NAME}_avx512)
else()
    list(APPEND FSH_ALL_ADDON_TARGETS ${PROJECT_NAME})
endif()

# Build mode: cmake-js passes CMAKE_BUILD_TYPE (Debug via `build:native --debug`,
# Release otherwise). Debug builds keep symbols + frame pointers and skip LTO /
# stripping so crashes are debuggable; Release is fully optimized + stripped.
string(TOLOWER "${CMAKE_BUILD_TYPE}" FSH_BUILD_TYPE_LOWER)
set(FSH_DEBUG OFF)
if(FSH_BUILD_TYPE_LOWER STREQUAL "debug")
    set(FSH_DEBUG ON)
endif()
message(STATUS "fast-fs-hash build type: ${CMAKE_BUILD_TYPE} (debug=${FSH_DEBUG})")

if(MSVC)
    if(FSH_DEBUG)
        set(FSH_C_FLAGS /Od /Zi /GS-)
    else()
        set(FSH_C_FLAGS /O2 /Oi /Ot /Oy /GL /GS- /DNDEBUG /Gy /Gw)
    endif()
    foreach(T IN LISTS FSH_ALL_ADDON_TARGETS)
        target_compile_options(${T} PRIVATE
            ${FSH_C_FLAGS}
            $<$<COMPILE_LANGUAGE:CXX>:/EHs-c->
            $<$<COMPILE_LANGUAGE:CXX>:/GR->
        )
        if(FSH_DEBUG)
            set_target_properties(${T} PROPERTIES LINK_FLAGS "/DEBUG")
        else()
            set_target_properties(${T} PROPERTIES LINK_FLAGS "/LTCG /OPT:REF /OPT:ICF=2 /DEBUG:NONE")
        endif()
    endforeach()
else()
    if(FSH_DEBUG)
        set(FSH_C_FLAGS
            -O0 -g -fno-omit-frame-pointer
            -fvisibility=hidden -fno-common
        )
    else()
        set(FSH_C_FLAGS
            -O3 -DNDEBUG -g0
            -fomit-frame-pointer -funroll-loops -fmerge-all-constants
            -fvisibility=hidden -ffunction-sections -fdata-sections
            -fno-unwind-tables -fno-asynchronous-unwind-tables
            -fno-stack-protector -fno-math-errno -fstrict-aliasing
            -fno-common
        )
    endif()

    foreach(T IN LISTS FSH_ALL_ADDON_TARGETS)
        target_compile_options(${T} PRIVATE ${FSH_C_FLAGS})
        target_compile_options(${T} PRIVATE
            $<$<COMPILE_LANGUAGE:CXX>:-fno-exceptions>
            $<$<COMPILE_LANGUAGE:CXX>:-fno-rtti>
            $<$<COMPILE_LANGUAGE:CXX>:-fvisibility-inlines-hidden>
        )
    endforeach()

    # The rest (LTO, PIC micro-opts, dead-code stripping) is release-only.
    if(NOT FSH_DEBUG)
        # LTO — prefer thin LTO on Apple (Clang), regular LTO elsewhere (musl
        # linker may not support LLVM thin-LTO bitcode relocations).
        if(APPLE)
            check_cxx_compiler_flag("-flto=thin" HAS_THIN_LTO)
            if(HAS_THIN_LTO)
                set(FSH_LTO_FLAG -flto=thin)
                # ld prunes the entries older than a week, and what goes past 1% of the free disk. A comma splits LINKER:.
                if(FSH_LTO_CACHE_DIR AND NOT FSH_LTO_CACHE_DIR MATCHES ",")
                    foreach(T IN LISTS FSH_ALL_ADDON_TARGETS)
                        target_link_options(${T} PRIVATE
                            "LINKER:-cache_path_lto,${FSH_LTO_CACHE_DIR}"
                            "LINKER:-prune_after_lto,604800,-max_relative_cache_size_lto,1"
                        )
                    endforeach()
                endif()
            endif()
        endif()
        if(NOT FSH_LTO_FLAG)
            check_cxx_compiler_flag("-flto" HAS_LTO)
            if(HAS_LTO)
                set(FSH_LTO_FLAG -flto)
            endif()
        endif()
        if(FSH_LTO_FLAG)
            foreach(T IN LISTS FSH_ALL_ADDON_TARGETS)
                target_compile_options(${T} PRIVATE ${FSH_LTO_FLAG})
                target_link_options(${T} PRIVATE ${FSH_LTO_FLAG})
            endforeach()
        endif()

        # Linux/FreeBSD PIC optimizations
        if(NOT APPLE)
            check_cxx_compiler_flag("-fno-semantic-interposition" HAS_NO_SEMANTIC_INTERPOSITION)
            if(HAS_NO_SEMANTIC_INTERPOSITION)
                foreach(T IN LISTS FSH_ALL_ADDON_TARGETS)
                    target_compile_options(${T} PRIVATE -fno-semantic-interposition)
                endforeach()
            endif()
            check_cxx_compiler_flag("-fno-plt" HAS_NO_PLT)
            if(HAS_NO_PLT)
                foreach(T IN LISTS FSH_ALL_ADDON_TARGETS)
                    target_compile_options(${T} PRIVATE -fno-plt)
                endforeach()
            endif()
        endif()

        # Linker flags for dead code elimination
        foreach(T IN LISTS FSH_ALL_ADDON_TARGETS)
            if(APPLE)
                target_link_options(${T} PRIVATE -Wl,-dead_strip -Wl,-x -Wl,-dead_strip_dylibs)
            else()
                target_link_options(${T} PRIVATE -Wl,--gc-sections -Wl,-s -Wl,--as-needed)
            endif()
        endforeach()
    endif()
endif()

# ARM64: NEON is baseline on AArch64 — no extra -march flags needed.
# Neither xxHash nor LZ4 uses ARM crypto extensions (AES/SHA), so +crypto
# would only let the compiler auto-vectorize with AES instructions, which
# provides no benefit here and causes SIGILL under QEMU user-mode emulation.
