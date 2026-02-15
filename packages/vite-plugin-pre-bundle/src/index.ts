import type { Plugin } from 'vite'

export interface PreBundleOptions {
  /**
   * Packages or folders to pre-bundle
   */
  include?: string[]

  /**
   * Packages or folders to exclude from pre-bundling
   */
  exclude?: string[]
}

/**
 * Vite plugin for pre-bundling packages or folders for faster test, benchmarks and serving
 */
export function preBundlePlugin(options: PreBundleOptions = {}): Plugin {
  return {
    name: 'vite-plugin-pre-bundle',

    enforce: 'pre',

    config() {
      // Plugin implementation will be added here
      return {
        optimizeDeps: {
          include: options.include || [],
          exclude: options.exclude || [],
        },
      }
    },
  }
}

export default preBundlePlugin
