// Re-export of the `fast-fs-hash` dependency, so a consumer can use it without declaring it.
//
// Deliberately a pass-through and not a bundle: the plugin keeps `fast-fs-hash` external, so this
// resolves to the very instance the plugin itself uses. fast-fs-hash is a native addon holding
// process-global state (the lease registry), and a second copy would silently split it.
export * from "fast-fs-hash";
