import { describe, expect, it } from "vitest";
import {
  formatGasStorageRegime,
  formatOilOnTheWater,
} from "../index.js";

describe("Analytical Physical Signal MCP formatters (OPA-EOW & OPA-OOW)", () => {
  it("formats OPA-EOW live ensemble percentiles, LNG scenarios, capacity basis, and regime shift alert", () => {
    const out = formatGasStorageRegime({
      signal: "OPA-EOW",
      regions: {
        eu: {
          index_code: "OPA-EOW-EU",
          location: "European Union (EU-27, GIE AGSI+)",
          status: "ok",
          current_storage_pct: 58.4,
          critical_threshold_pct: 20,
          projected_eow_p10: 13.6,
          projected_eow_p50: 19.7,
          projected_eow_p90: 25.2,
          prob_below_critical_pct: 50.0,
          prob_shift_pp: 18.0,
          regime_shift_flag: true,
          trajectory_paths: 500,
          ensemble_model_label: "ECMWF IFS 0.25° 50-member ensemble (00Z/12Z 15-day cycles)",
          ensemble_members: 50,
          scenarios: {
            base: { label: "Base LNG", projected_eow_p50: 19.7, prob_below_critical_pct: 50.0 },
            tight_lng: { label: "Tight LNG", projected_eow_p50: 13.7, prob_below_critical_pct: 90.0 },
          },
          storage_as_of: "2026-12-10T06:00:00Z",
          end_of_winter_date: "2027-03-31",
        },
      },
    });

    expect(out).toContain("OPA-EOW-EU");
    expect(out).toContain("P10 13.6% | P50 19.7% | P90 25.2%");
    expect(out).toContain("LNG scenarios:");
    expect(out).toContain("Regime Shift Alert: YES (+18pp shift");
    expect(out).toContain("https://www.oilpriceapi.com/signals/eu-gas-winter-risk");
  });

  it("formats OPA-EOW off_season cleanly without saying refreshing", () => {
    const out = formatGasStorageRegime({
      signal: "OPA-EOW",
      regions: {
        eu: {
          index_code: "OPA-EOW-EU",
          status: "off_season",
          current_storage_pct: 72.0,
          next_winter_tracking_starts: "2026-11-01",
        },
      },
    });

    expect(out).toContain("off_season");
    expect(out).not.toContain("refreshing");
  });

  it("formats OPA-OOW honestly as 5-basin floating storage without fabricating zero barrels", () => {
    const out = formatOilOnTheWater({
      index_code: "OPA-OOW",
      status: "awaiting_ais_ingestion",
      message: "Pre-launch: awaiting AIS telemetry and vessel-registry design draughts.",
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
          bpd_capacity: 20_900_000,
          latest_observation: null,
        },
      ],
    });

    expect(out).toContain("OPA-OOW");
    expect(out).toContain("5-basin floating storage: unavailable (never fabricated as zero)");
    expect(out).toContain("Persian Gulf & Fujairah: awaiting AIS");
    expect(out).toContain("OPA-HORMUZ (Strait of Hormuz) [20.9M b/d EIA 1H25 ref]: awaiting initial AIS snapshot");
  });
});
