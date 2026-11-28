# Spoken Parts: refined brief, what is built, and the demo

Written 28 November 2026 for Terminal X26. Three parts: the refined prompt, what
exists in the code today, and the demo script.

## 1. The refined prompt

> **Build Spoken Parts: you say an object, you get a part you can make.**
>
> A web CAD app driven entirely through VoiceOS over a local MCP server. The
> mouse says *where*, the voice says *what* and *how much*, and no model sits
> between the sentence and the geometry: a parser turns speech into commands in
> milliseconds, and the VoiceOS agent uses the same commands as tools for
> anything open-ended.
>
> It does four things, in this order of importance:
>
> 1. **Idea to CAD.** "Make me a phone stand" builds a real B-rep solid
>    (OpenCascade in the browser) with sensible default sizes. No numbers
>    needed.
> 2. **Everything is a parameter.** Every number of every step has a name
>    (`angle`, `lip`, `hole1_diameter`). Say it, drag its slider, or let an
>    agent set it; the part rebuilds as you go.
> 3. **It tells you what is wrong before you make it.** After every change the
>    app checks the part against physics (does it tip over when you tap the
>    screen, does it wobble, how much load does it hold) and against the way it
>    will be made (3D printing, laser cutting, CNC: wall too thin, hole too
>    close to an edge, corners a cutter cannot reach, a shape a laser cannot
>    cut). Each problem is shown on the model with its measured numbers and
>    repaired with one phrase: "fix it".
> 4. **Old files become parametric.** Drop a DXF or SVG (dumb lines, arcs and
>    circles) and it comes back as a plate with screw holes by size, slots,
>    cutouts and rounded corners, each one an editable step. "Make the holes
>    M5" then changes all of them.
>
> **Demo constraint.** The judges are software people. The object must be
> something on their own desk, the failure must be obvious without knowing any
> CAD, and the fix must be one spoken phrase. A phone stand that tips over when
> you tap the screen is that object.
>
> **Engineering constraints.** One execution path for typing, dictation, hooks,
> fast intents and agent tools. One file (`src/core/tools.ts`) defines every
> tool, so the manifest, the server and the tests cannot disagree. Every fix
> runs as ordinary commands, so "undo" always works. Checks must cost under a
> millisecond so the "heard, built in N ms" number stays honest.

What changed from the original wording: it now names one object and one
failure for the demo, ranks the four capabilities, says what "physics" and
"manufacturing limits" concretely mean, and states the constraints that keep
the voice path fast.

## 2. What is built (this session)

| Capability | Where | State |
| --- | --- | --- |
| Phone or tablet stand as a base shape, 7 parameters | `src/core/stand.ts`, `src/kernel/core.ts`, `src/core/session.ts` | Built, tested against the real kernel |
| Design checks: tip-over under a tap, rest stiffness, bracket load rating, thin wall, thin floor, hole to edge, hole too small, slot too narrow, sharp inside corners, overhang, bed fit, not-a-flat-part | `src/core/dfm.ts` | Built, tested |
| Three ways of making it, each with its own limits; follows the material unless chosen | `src/core/dfm.ts` | Built, tested |
| One-phrase fixes, one undo per fix, "fix all" | `Session.fix` | Built, tested |
| A new problem is announced by the command that caused it | `ExecResult.alert`, toast in the app, row in the VoiceOS card, line in the agent's context | Built; app verified in a browser, VoiceOS side not run |
| Named parameters: list, set by name, set by everyday word, nudge | `src/core/params.ts` | Built, tested |
| Panel under the steps: status pill, process switch, issues with Fix buttons, live sliders, marker on the model | `src/app/components/DesignPanel.tsx` | Built, verified in a browser |
| DXF and SVG to editable steps (plate or disc, holes by screw size, corner-hole layout, slots, cutouts, rounded corners; inches or mm) | `src/core/import2d.ts`, drop anywhere or the Import button | Built, tested, verified in a browser |
| MCP tools `check_design`, `fix_design_issue`, `set_parameter`, `list_parameters`; `create_part` takes `phone_stand` | `src/core/tools.ts` | Built, unit tested; not yet rebuilt into the VoiceOS bundle |
| `look_at_part`: a picture of the view for the agent, from the current camera or a named side; a 1024 px copy travels to the model and the full PNG is saved in the export folder | `src/app/snapshot.ts`, `src/core/tools.ts`, `voiceos/src/server.ts` | Built; run end to end through a test hub. Whether VoiceOS shows an image result to its model is not checked |
| Spoken sentences for all of the above | `src/core/parser.ts` | Built, tested |

Tests: `npx vitest run tests/design.test.ts tests/design-io.test.ts` (27 tests).

Not built: STEP import, text
engraving, shell, an `import` tool that takes a file path from VoiceOS (import
is drop-in-the-browser only). The overhang check ignores stands, because a
stand prints on its side with no overhang at all.

Ideas taken from the Fusion 360 and Blender MCP servers surveyed: named
parameters (`get_parameters` / `set_parameter` in faust-machines and Onshape),
a design audit (build123d-mcp), and the physical-properties idea behind the
tip-over check, and the screenshot-to-model tool that nearly every one of those
servers has (`look_at_part` here).

## 3. The demo

### Before you start

- Rebuild and reload, or VoiceOS will not know the new sentences and tools:
  `npm run build`, restart `npm start`, `node voiceos/register.mjs`, press
  Reload on Spoken Parts in VoiceOS.
- Have one old drawing on the desktop. Any DXF exported from the app works:
  make a plate with four M4 holes, a slot and filleted corners, say "export the
  DXF", and use that file.
- Tab focused, command bar clicked, VoiceOS dictation key ready.

### 60 seconds

| Time | Say or do | What the judges see |
| --- | --- | --- |
| 0:00 | "Make me a phone stand." | A stand appears. Top bar: heard, built in about 100 ms. Checks pill is green. |
| 0:07 | "Make the base 60." | It shrinks. Pill turns red: *Tips over when you tap the screen, 0.32 N, needs 1.5 N*. A marker lands on the back edge. |
| 0:15 | "Fix it." | Base grows to 115. Pill goes green: all checks pass for 3D printing. |
| 0:22 | Drag the Angle slider. | The stand leans back and forth live, rebuilt about every 10 ms. |
| 0:30 | "Check it for laser cutting." | *Not a flat part.* The fix offered is to print it instead. "Fix it." |
| 0:38 | Drop the old DXF on the window. | "Rebuilt old-mount.dxf as a 96 by 64 plate, 4 M4 holes in the corners, 1 slot and 4 mm rounded corners." Eight sliders appear. |
| 0:46 | "Make the holes M5." | All four change. |
| 0:52 | Agent Mode: "Export the STL and send it to the build channel." | Confirmation card, file lands in Slack. |

One line to say over it: "It is a compiler for physical objects. The checks are
the type errors, and 'fix it' is the quick fix."

### If the demo is five minutes, live

The same script, then let a judge speak: hand them the dictation key and have
them say "make me a tablet stand", "lean it back to 45 degrees", "will it tip
over". Then switch the process to CNC on the imported plate and add "cut a
window 20 by 10 here" to show the sharp-corner check and its fix.

### If something goes wrong

"Undo" always works, and one fix is one undo. Every sentence above also works
typed into the command bar. If VoiceOS is not reloaded in time, dictation into
the command bar still runs all of it, because that path only needs the browser
tab.

## 4. What the event page says

Checked against events.cantutor.ai on the day. Three things differ from what we
assumed, so confirm them with the organisers:

- The page describes the demo as five minutes in front of the judges, live, no
  slides. It does not mention a one-minute video.
- The judges page lists Plyxl (YC, automation for manufacturing and finance
  teams), not Pixlr. A manufacturability check is close to what Plyxl sells to.
- VoiceOS is listed as a sponsor. No VoiceOS founder appears on the judges
  page.

The rules also say a project started before the event is not allowed, while
libraries and frameworks are fine. This repository has commits from before
10:00. That is a question for the team, not for the code.
