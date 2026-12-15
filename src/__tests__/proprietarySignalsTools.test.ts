import { describe, expect, it } from "vitest";
import {
  formatGasStorageRegime,
  formatOilOnTheWater,
} from "../index.js";

describe("Proprietary Physical Signal MCP formatters (OPA-EOW & OPA-OOW)", () => {
  it("formats OPA-EOW live ensemble percentiles and regime shift alert", () => {
    const out = formatGasStorageRegime({
      signal: "OPA-EOW",
      regions: {
        eu: {
          index_code: "OPA-EOW-EU",
          location: "European Union (GIE AGSI+)",
          status: "ok",
          current_storage_pct: 62.5,
          critical_threshold_pct: 20,
          projected_eow_p10: 15.8,
          projected_eow_p50: 24.4,
          projected_eow_p90: 33.0,
          prob_below_critical_pct: 34.0,
          prob_shift_pp: 18.0,
          regime_shift_flag: true,
          ensemble_model_label: "ECMWF IFS 0.25° 50-member ensemble",
          ensemble_members: 50,
          storage_as_of: "2026-12-14T06:00:00Z",
          end_of_winter_date: "2027-03-31",
        },
      },
    });

    expect(out).toContain("OPA-EOW-EU");
    expect(out).toContain("P10 15.8% | P50 24.4% | P90 33%");
    expect(out).toContain("Regime Shift Alert: YES (18pp shift");
    expect(out).toContain("https://www.oilpriceapi.com/signals/eu-gas-winter-risk");
  });

  it("formats OPA-OOW honestly when awaiting AIS ingestion without fabricating zero barrels", () => {
    const out = formatOilOnTheWater({
      index_code: "OPA-OOW",
      status: "awaiting_ais_ingestion",
      message: "Collector wired and awaiting AIS telemetry.",
      basins: {
        persian_gulf: {
          code: "OPA_OOW_PERSIAN_GULF_BBL",
          name: "Persian Gulf & Fujairah",
          status: "awaiting_ais_ingestion",
          floating_storage_mmbbl: null,
          floating_tanker_count: null,
        },
      },
      chokepoints: [
        {
          index_code: "OPA-HORMUZ",
          code: "hormuz",
          name: "Strait of Hormuz",
          latest_observation: null,
        },
      ],
    });

    expect(out).toContain("OPA-OOW");
    expect(out).toContain("unavailable (never fabricated as zero)");
    expect(out).toContain("Persian Gulf & Fujairah: awaiting AIS");
    expect(out).toContain("OPA-HORMUZ (Strait of Hormuz): awaiting initial AIS snapshot");
  });
});
