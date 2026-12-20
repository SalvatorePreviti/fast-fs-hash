/*
 * Copyright (c), 2016 David Aguilar
 * Based on the fnmatch implementation from OpenBSD.
 *
 * Copyright (c) 1989, 1993, 1994
 *  The Regents of the University of California.  All rights reserved.
 *
 * This code is derived from software contributed to Berkeley by
 * Guido van Rossum.
 *
 * Redistribution and use in source and binary forms, with or without
 * modification, are permitted provided that the following conditions
 * are met:
 * 1. Redistributions of source code must retain the above copyright
 *    notice, this list of conditions and the following disclaimer.
 * 2. Redistributions in binary form must reproduce the above copyright
 *    notice, this list of conditions and the following disclaimer in the
 *    documentation and/or other materials provided with the distribution.
 * 3. Neither the name of the University nor the names of its contributors
 *    may be used to endorse or promote products derived from this software
 *    without specific prior written permission.
 *
 * THIS SOFTWARE IS PROVIDED BY THE REGENTS AND CONTRIBUTORS ``AS IS'' AND
 * ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
 * IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE
 * ARE DISCLAIMED.  IN NO EVENT SHALL THE REGENTS OR CONTRIBUTORS BE LIABLE
 * FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
 * DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS
 * OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION)
 * HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT
 * LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY
 * OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF
 * SUCH DAMAGE.
 */

#include <ctype.h>
#include <string.h>
#include <stdio.h>

#include "wildmatch.h"

#ifdef __cplusplus
extern "C" {
#endif

#define EOS '\0'
#define RANGE_MATCH 1
#define RANGE_NOMATCH 0
#define RANGE_ERROR -1

#define check_flag(flags, opts) ((flags) & (opts))

static int rangematch(const char *, char, int, const char **);

/* A loop, as the stack may be small and the stars many. One star and one "**" + "/"
 * to go back to do: a later one could take all that an earlier one still may. */
int wildmatch(const char *pattern, const char *string, int flags)
{
    const char *const start = pattern;
    const char *star = NULL; /* What follows the star, last tried at: */
    const char *starat = NULL;
    const char *deep = NULL; /* What follows the "**" + "/", last tried at: */
    const char *deepat = NULL;
    const char *newp;
    char c;
    int bounded;
    int wild;

    /* WM_WILDSTAR implies WM_PATHNAME. */
    if (check_flag(flags, WM_WILDSTAR)) {
        flags |= WM_PATHNAME;
    }

    for (;;) {
        switch (c = *pattern++) {
        case EOS:
            if (*string == EOS)
                return WM_MATCH;
            break;
        case '?':
            if (*string == EOS || (*string == '/' && check_flag(flags, WM_PATHNAME)))
                break;
            ++string;
            continue;
        case '*':
            wild = check_flag(flags, WM_WILDSTAR) && *pattern == '*';
            bounded = pattern - 1 == start || pattern[-2] == '/';
            while (*pattern == '*') {
                ++pattern;
            }
            if (wild) {
                /* Collapse slash-** patterns: several in a row are one. */
                while (*pattern == '/' && pattern[1] == '*' && pattern[2] == '*') {
                    bounded = 1;
                    ++pattern;
                    while (*pattern == '*') {
                        ++pattern;
                    }
                }
                if (*pattern == EOS) {
                    if (bounded || strchr(string, '/') == NULL)
                        return WM_MATCH;
                    break;
                }
                if (*pattern != '/')
                    break;
                ++pattern;
                if (bounded) {
                    deep = pattern;
                    deepat = string;
                    star = NULL;
                }
                continue;
            }
            if (*pattern == EOS && (!check_flag(flags, WM_PATHNAME) || strchr(string, '/') == NULL))
                return WM_MATCH;
            star = NULL;
            if (*pattern == EOS)
                break;
            if (*pattern == '/' && check_flag(flags, WM_PATHNAME)) {
                if ((string = strchr(string, '/')) == NULL)
                    break;
            } else if (*string == EOS) {
                break;
            } else {
                star = pattern;
                starat = string;
            }
            continue;
        case '[':
            if (*string == EOS || (*string == '/' && check_flag(flags, WM_PATHNAME)))
                break;
            switch (rangematch(pattern, *string, flags, &newp)) {
            case RANGE_ERROR:
                /* not a good range, treat as normal text */
                ++string;
                goto normal;
            case RANGE_MATCH:
                pattern = newp;
                ++string;
                continue;
            default:
                break;
            }
            break;
        case '\\':
            if (!check_flag(flags, WM_NOESCAPE)) {
                if ((c = *pattern) == EOS)
                    break;
                ++pattern;
            }
            /* FALLTHROUGH */
        default:
        normal:
            if (c != *string && !(check_flag(flags, WM_CASEFOLD) &&
                 (tolower((unsigned char)c) ==
                 tolower((unsigned char)*string))))
                break;
            ++string;
            continue;
        }
        /* No match from here: the star takes one more, else the "**" one more name. */
        if (star != NULL &&
            !(*starat == '/' && check_flag(flags, WM_PATHNAME)) && *++starat != EOS) {
            pattern = star;
            string = starat;
        } else if (deep != NULL && (deepat = strchr(deepat, '/')) != NULL) {
            star = NULL;
            pattern = deep;
            string = ++deepat;
        } else {
            return WM_NOMATCH;
        }
    }
}

static int
rangematch(const char *pattern, char test, int flags, const char **newp)
{
    int negate, ok;
    char c, c2;
    char tmp;

    /*
     * A bracket expression starting with an unquoted circumflex
     * character produces unspecified results (IEEE 1003.2-1992,
     * 3.13.2).  This implementation treats it like '!', for
     * consistency with the regular expression syntax.
     * J.T. Conklin (conklin@ngai.kaleida.com)
     */
    if ((negate = (*pattern == '!' || *pattern == '^')))
        ++pattern;

    if (check_flag(flags, WM_CASEFOLD))
        test = tolower((unsigned char)test);

    /*
     * A right bracket shall lose its special meaning and represent
     * itself in a bracket expression if it occurs first in the list.
     * -- POSIX.2 2.8.3.2
     */
    ok = 0;
    c = *pattern++;
    do {
        if (c == '\\' && !check_flag(flags, WM_NOESCAPE))
            c = *pattern++;

        if (c == EOS)
            return RANGE_ERROR;

        if (c == '/' && check_flag(flags, WM_PATHNAME))
            return RANGE_NOMATCH;

        if (*pattern == '-'
            && (c2 = *(pattern+1)) != EOS && c2 != ']') {
            pattern += 2;
            if (c2 == '\\' && !check_flag(flags, WM_NOESCAPE))
                c2 = *pattern++;
            if (c2 == EOS)
                return RANGE_ERROR;

            if (check_flag(flags, WM_CASEFOLD)) {
                c = tolower((unsigned char)c);
                c2 = tolower((unsigned char)c2);
            }
            if (c > c2) {
                tmp = c2;
                c2 = c;
                c = tmp;
            }
            if (c <= test && test <= c2) {
                ok = 1;
            }
        }

        if (c == '[' && *pattern == ':' && *(pattern+1) != EOS) {

            #define match_pattern(name) \
                !strncmp(pattern+1, name, sizeof(name)-1)

            #define check_pattern(name, predicate, value) {{ \
                if (match_pattern(name ":]")) { \
                    if (predicate(value)) { \
                        ok = 1; \
                    } \
                    pattern += sizeof(name ":]"); \
                    continue; \
                } \
            }}

            if (match_pattern(":]")) {
                continue;
            }
            check_pattern("alnum", isalnum, test);
            check_pattern("alpha", isalpha, test);
            check_pattern("blank", isblank, test);
            check_pattern("cntrl", iscntrl, test);
            check_pattern("digit", isdigit, test);
            check_pattern("graph", isgraph, test);
            check_pattern("lower", islower, test);
            check_pattern("print", isprint, test);
            check_pattern("punct", ispunct, test);
            check_pattern("space", isspace, test);
            check_pattern("xdigit", isxdigit, test);
            c2 = check_flag(flags, WM_CASEFOLD) ? toupper(test) : test;
            check_pattern("upper", isupper, c2);
            /* fallthrough means match like a normal character */
        }
        if (c == test) {
            ok = 1;
        }
    } while ((c = *pattern++) != ']');

    *newp = (const char *)pattern;
    return (ok == negate) ? RANGE_NOMATCH : RANGE_MATCH;
}

#ifdef __cplusplus
}
#endif
