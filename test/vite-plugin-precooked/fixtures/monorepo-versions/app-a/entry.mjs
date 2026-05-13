// Thin wrapper so `dual-target` is a transitive externalized dep
// resolved against THIS file's location. Without a wrapper, `dual-target`
// would be the bundle entry itself and there'd be nothing to externalize.
export { PAYLOAD, VERSION } from "dual-target";
