// A `.js` file in a "type": "module" package — ESM by the package manifest, not the extension.
export const selfUrl = import.meta.url;
export const selfDirname = import.meta.dirname;
