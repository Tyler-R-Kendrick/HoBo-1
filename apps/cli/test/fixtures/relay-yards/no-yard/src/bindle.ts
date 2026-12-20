import { bindle } from "@hobo/bindles";

export default bindle("relay-fixture", (b) => ({ relay: b.api() }));
