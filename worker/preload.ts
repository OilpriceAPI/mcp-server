// Evaluated before any src/ module (first import in worker/index.ts).
// Workers has no bundled filesystem, so the pinned product-facts artifact is
// imported as text (see `rules` in wrangler.jsonc) and handed to
// src/productFacts.ts, which verifies the same SHA-256 it checks on Node.
import artifact from "../src/product-facts.v2.json";
import sha256 from "../src/product-facts.v2.sha256";

(globalThis as Record<string, unknown>).__OPA_PINNED_PRODUCT_FACTS__ = {
  artifact: artifact as unknown as string,
  sha256: sha256 as unknown as string,
};
