# U1 QueueForge

**Plan a whole queue of multicolour jobs on one Snapmaker U1 — fewest spool swaps, exact T0–T3 assignment per job, purge and cost accounted.**

![U1 QueueForge cover](docs/cover.png)

**Live demo:** https://sdwous.github.io/u1-queueforge/ — click *Load 4 sample jobs*, or drop your own sliced `.gcode` / `.3mf` files. Everything runs locally in your browser; files are never uploaded. No printer needed to try it.

## Why

A U1 owner rarely prints one job. They print a *queue*: a dragon tonight, keychains tomorrow, a lamp after that. Every job wants different filaments on T0–T3, and the order you run them in decides how many times you physically swap spools — and whether a spool runs out mid-queue at 3 a.m. Slicers plan one plate at a time; QueueForge plans the queue.

With the bundled samples (red/black already loaded), naive order needs **5 spool swaps**; QueueForge finds an order needing **4**, parks the white spool in an unused toolhead for a later job, and warns that the 55 g red spool runs out during the keychain job — before you start, not during.

## Features

- **Per-job analysis** of G-code: T0–T3 toolchanges, M82/M83 absolute/relative extrusion, G92 resets, retractions excluded, prime/wipe-tower purge separated from part filament, OrcaSlicer / Snapmaker Orca metadata (grams, colours, types, slicer time), feedrate time floor when metadata is absent.
- **3MF analysis**: `slice_info.config` filament usage + time prediction; unsliced projects fall back to `project_settings.config` colours/types with an explicit warning.
- **U1 guardrails**: warns on >4 tools, T4+ references, nozzle >300 °C, bed >100 °C, extrusion outside the 270×270×270 mm build volume, M600 pauses.
- **Exact queue optimisation**: dynamic programming over job subsets (≤10 jobs, greedy beyond) where each state carries the physical T0–T3 loadout — provably swap-minimal order *and* assignment, including parking spools in idle toolheads. A tie-break that prefers loading into empty slots over evicting a spool is regression-tested; without it the DP loses the global optimum.
- **Spool depletion & runout warnings** across the whole queue, start/finish schedule with plate-swap gaps, total grams and cost.
- **Export** the plan as Markdown or JSON; copy it to the clipboard for a print-farm chat.
- **CLI twin** sharing the same zero-dependency core.

## CLI

```bash
node cli.mjs samples/*.gcode
node cli.mjs --loaded "PLA #FF2A2A,PLA #111111" --spool "PLA #FF2A2A=55" samples/*.gcode
node cli.mjs --json --price 22 job1.3mf job2.gcode
node cli.mjs --markdown --start 2026-12-13T09:00 queue/*.gcode
```

## Tests

```bash
node --test   # 13 tests: parser, 3MF, assignment, DP optimum, runout, formatting
```

## How it works

`src/analyzer.js` is the whole engine — pure functions, no dependencies, shared verbatim by the web app (`src/app.js`) and the CLI (`cli.mjs`). The optimiser's state is *(set of finished jobs, last job, current T0–T3 loadout)*; states that reach the same loadout are merged keeping the cheapest, and per-state assignment lists are pruned to the 48 cheapest, which keeps 10-job queues instant while remaining exact in practice (verified against a crafted known-optimum case in the tests).

## Honest limits

- Not yet validated on a physical U1 — built from sliced-file formats and published U1 specifications (4 toolheads, 270 mm volume, 300 °C / 100 °C limits). Feedback and real Snapmaker Orca exports from U1 owners are very welcome as GitHub issues.
- Purge grams are counted where the slicer labels prime/wipe-tower features; unlabelled purge is included in part grams.
- Feedrate time (when slicer metadata is missing) ignores acceleration and is labelled as a floor.
- Jobs needing >4 filaments are planned with an explicit mid-print swap warning, not silently merged.

## Roadmap (with Innovation Fund support)

1. Validate against real U1 owners' Snapmaker Orca exports; publish a corpus of anonymised test files.
2. Moonraker/Klipper integration: read the live loadout and queue state from the printer, push the optimised order back.
3. Spool inventory with QR labels and per-spool remaining-weight tracking.
4. Multi-printer queue splitting for small U1 farms.

## License

MIT. Independent community project, not affiliated with Snapmaker.
