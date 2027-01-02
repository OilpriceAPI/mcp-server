import { describe, expect, it } from "vitest";
import { COMMODITY_ALIASES } from "../index.js";

describe("INDIAN_CRUDE_BASKET_USD aliases", () => {
  it("maps common Indian crude basket phrases to INDIAN_CRUDE_BASKET_USD", () => {
    expect(COMMODITY_ALIASES["indian basket"]).toBe("INDIAN_CRUDE_BASKET_USD");
    expect(COMMODITY_ALIASES["indian crude"]).toBe("INDIAN_CRUDE_BASKET_USD");
    expect(COMMODITY_ALIASES["indian crude basket"]).toBe("INDIAN_CRUDE_BASKET_USD");
  });
});
