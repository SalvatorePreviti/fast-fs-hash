import { describe, expect, it } from 'vitest'
import { preBundlePlugin } from './plugin'

describe('preBundlePlugin', () => {
  it('should create a plugin with the correct name', () => {
    const plugin = preBundlePlugin()
    expect(plugin.name).toBe('vite-plugin-pre-bundle')
  })

  it('should have enforce set to pre', () => {
    const plugin = preBundlePlugin()
    expect(plugin.enforce).toBe('pre')
  })

  it('should accept options', () => {
    const options = {
      include: ['package1', 'package2'],
      exclude: ['package3'],
    }
    const plugin = preBundlePlugin(options)
    expect(plugin).toBeDefined()
  })

  it('should return config with optimizeDeps', async () => {
    const options = {
      include: ['test-package'],
      exclude: ['excluded-package'],
    }
    const plugin = preBundlePlugin(options)

    if (typeof plugin.config === 'function') {
      // biome-ignore lint/suspicious/noExplicitAny: test stub for plugin context
      const config = await plugin.config.call({} as any, {}, { command: 'serve', mode: 'development' })
      expect(config).toHaveProperty('optimizeDeps')
      expect(config?.optimizeDeps?.include).toEqual(['test-package'])
      expect(config?.optimizeDeps?.exclude).toEqual(['excluded-package'])
    }
  })
})
