// What the user sees and what the agent reads after a tool or hook ran:
// notch cards built from the hub's answer, and the short description of the
// part that lets the agent resolve "this" and "here".

import { realIssues } from "../../src/core/dfm";
import { materialName } from "../../src/core/describe";
import { num } from "../../src/core/numbers";
import type { HubStatus, PartSummary, PointerSummary, WireFile, WireResult } from "../../src/core/protocol";
import type { GlanceBlock, Vec3 } from "../../src/core/types";
import { clampGlance, clip } from "./glance";

const APP = "Spoken Parts";

const TYPE_LABELS: Record<string, string> = {
  create: "New part", extrude: "Extrude", hole: "Hole", slot: "Slot", pocket: "Pocket", pattern: "Pattern", cpattern: "Circular pattern",
  fillet: "Fillet", chamfer: "Chamfer", kit: "Kit holes", edit: "Edit", resize: "Resize", delete: "Delete", move: "Move",
  undo: "Undo", redo: "Redo", goto: "Go back", reset: "Start over", view: "View", display: "Display", section: "Section",
  zoom: "Zoom", spin: "Spin", orbit: "Turn view", rotate: "Rotate", mirror: "Mirror", inspect: "Measure", material: "Material", kitset: "Kit", export: "Export", select: "Selection", unknown: "Not understood",
  check: "Lint", fix: "Auto-Fix", process: "Process", param: "Parameter",
};

const LINT_LABEL: Record<string, string> = { "3d_print": "3D Print", laser_cut: "Laser Cut", cnc: "CNC" };

export function sizeText(size: Vec3 | null | undefined): string | undefined {
  if (!size) return undefined;
  return `${num(size[0])} × ${num(size[1])} × ${num(size[2])} mm`;
}

export function bytesText(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "";
  if (n >= 1024 * 1024) return `${num(n / (1024 * 1024), 1)} MB`;
  if (n >= 1024) return `${num(n / 1024, n >= 10240 ? 0 : 1)} KB`;
  return `${Math.round(n)} B`;
}

/** Keep the end of a path: the file name matters more than the drive. */
function pathTail(path: string, max: number): string {
  return path.length <= max ? path : `…${path.slice(path.length - max + 1)}`;
}

export function pointerText(p: PointerSummary | null | undefined): string | undefined {
  if (!p) return undefined;
  const picked: string[] = [];
  if (p.selectedEdges > 0) picked.push(`${p.selectedEdges} edge${p.selectedEdges === 1 ? "" : "s"}`);
  if (p.selectedFaces > 0) picked.push(`${p.selectedFaces} face${p.selectedFaces === 1 ? "" : "s"}`);
  return picked.length ? `${p.desc}; ${picked.join(" and ")} selected` : p.desc;
}

function partPairs(state: PartSummary | null | undefined, pointer?: PointerSummary | null): [string, string][] {
  if (!state) return [];
  const pairs: [string, string][] = [];
  const size = sizeText(state.size);
  if (size) pairs.push(["Size", size]);
  pairs.push(["Steps", String(state.steps.length)]);
  // The hardware linter, red or green, for the process it was linted for.
  if (state.lint) pairs.push(["Linter", `${state.lint.passed ? "✓ Manufacturable" : `✕ ${state.lint.issues} issue${state.lint.issues === 1 ? "" : "s"}`} · ${LINT_LABEL[state.lint.process] ?? state.lint.process}`]);
  if (state.material) pairs.push(["Material", materialName(state.material)]);
  const pointing = pointerText(pointer);
  if (pointing) pairs.push(["Pointing at", pointing]);
  return pairs;
}

/** One list row per sentence the app said. Long sentences move to the subtitle so nothing is cut mid-word in the title. */
function sayRow(r: WireResult): Record<string, unknown> {
  const say = String(r.say ?? "").trim() || (r.ok ? "Done." : "That did not work.");
  const row: Record<string, unknown> = say.length <= 60 ? { title: say } : { title: TYPE_LABELS[r.type] ?? APP, subtitle: say };
  if (!r.ok) row.badge = { text: "Failed", tone: "bad" };
  return row;
}

/**
 * The card for a finished tool call or hook. The app's own card wins when it
 * sent one that survives validation; otherwise a small one is built here.
 */
export function resultCard(results: WireResult[], state: PartSummary | null, files: WireFile[] = []): GlanceBlock[] {
  const last = results[results.length - 1];
  if (last?.card) {
    const own = clampGlance(last.card);
    if (own.length) return own;
  }
  const allOk = results.every((r) => r.ok);
  const blocks: unknown[] = [{ type: "header", icon: !allOk ? "x" : files.length ? "file" : "check", title: APP, trailing: state?.steps.length ? state.name : undefined }];
  if (files.length) {
    blocks.push({ type: "list", header: files.length === 1 ? "Exported file" : "Exported files", rows: files.map((f) => ({ icon: "file", title: f.name, subtitle: pathTail(f.path, 72), trailing: bytesText(f.size) })) });
  } else if (results.length) {
    // A design problem the change brought in rides along as its own row.
    const alerts = results.filter((r) => r.ok && r.alert).map((r) => ({ title: "Design check", subtitle: String(r.alert), badge: { text: "Issue", tone: "bad" } }));
    blocks.push({ type: "list", rows: [...results.map(sayRow), ...alerts.slice(-1)] });
  }
  const pairs = partPairs(state);
  if (pairs.length) blocks.push({ type: "keyValue", pairs });
  return clampGlance(blocks);
}

/** The card for get_part_state: the last steps and what the pointer is on. */
export function stateCard(status: HubStatus): GlanceBlock[] {
  const tab = status.active;
  const part = tab?.part;
  const steps = part?.steps ?? [];
  const shown = steps.slice(-6);
  const rows = shown.length
    ? shown.map((s) => ({ title: `${s.n}. ${s.title}`, subtitle: s.detail, badge: s.ok ? undefined : { text: "Failed", tone: "bad" } }))
    : [{ title: "No part yet", subtitle: 'Say "start a plate 96 by 64, 3 thick"' }];
  const blocks: unknown[] = [
    { type: "header", icon: "sparkle", title: APP, trailing: steps.length ? part?.name : undefined },
    { type: "list", header: steps.length > shown.length ? `Last ${shown.length} of ${steps.length} steps` : undefined, rows },
  ];
  const pairs = partPairs(part, tab?.pointer);
  if (pairs.length) blocks.push({ type: "keyValue", pairs });
  return clampGlance(blocks);
}

/** A one-line card for an answer that has no hub result behind it. */
export function noteCard(text: string, iconName: "sparkle" | "check" | "x" = "sparkle"): GlanceBlock[] {
  return clampGlance([{ type: "header", icon: iconName, title: APP }, { type: "list", rows: [text.length <= 60 ? { title: text } : { title: APP, subtitle: text }] }]);
}

/** The data half of get_part_state: what the model narrates from. */
export function stateData(status: HubStatus): Record<string, unknown> {
  const tab = status.active;
  const part = tab?.part ?? null;
  const p = tab?.pointer ?? null;
  return {
    part: part
      ? { name: part.name, size_mm: part.size ? part.size.map((v) => Number(num(v))) : null, volume_mm3: Number(num(part.volume, 1)), material: part.material, kit: part.kit, steps: part.steps, process: part.process ?? null, lint: part.lint ?? null, design_issues: part.issues ?? [], parameters: part.params ?? [] }
      : null,
    pointer: p ? { kind: p.kind, description: p.desc, point_mm: p.point.map((v) => Number(num(v))), selected_faces: p.selectedFaces, selected_edges: p.selectedEdges } : null,
    tab: tab ? { focused: tab.focused, visible: tab.visible } : null,
    how_to_use: 'To act on what the user is pointing at or has selected, pass "pointer" for face, where or edges. Never ask for coordinates.',
  };
}

/**
 * A compact description of the part and the pointer for the agent, sent as
 * hook context when the Spoken Parts tab has focus. At most 2000 characters,
 * the cap VoiceOS applies.
 */
export function contextText(status: HubStatus): string {
  const tab = status.active;
  if (!tab) return "";
  const part = tab.part;
  const lines: string[] = ["The user has the Spoken Parts CAD app open and in focus. Requests about a part, plate, bracket, hole, edge or face are about it."];
  if (part.steps.length) {
    const size = sizeText(part.size);
    lines.push(`Part: ${part.name}${size ? `, ${size} overall` : ""}, material ${materialName(part.material)}, ${part.steps.length} step${part.steps.length === 1 ? "" : "s"}.`);
    const shown = part.steps.slice(-12);
    if (shown.length < part.steps.length) lines.push(`Steps (last ${shown.length}):`);
    else lines.push("Steps:");
    for (const s of shown) lines.push(`${s.n}. ${clip(`${s.title}: ${s.detail}`, 110) ?? s.title}${s.ok ? "" : " (failed)"}`);
  } else {
    lines.push('There is no part yet. A request like "start a plate 96 by 64, 3 thick" creates one.');
  }
  const found = realIssues(part.issues ?? []);
  if (part.lint) {
    lines.push(`Hardware linter (${part.lint.process}): ${part.lint.passed ? "PASS, manufacturable" : `FAIL, ${part.lint.issues} issue${part.lint.issues === 1 ? "" : "s"} (${part.lint.rules.join(", ")})`}. Say: "${part.lint.summary}"${part.lint.passed ? "" : " auto_fix_for_process repairs them."}`);
  }
  if (found.length) {
    lines.push(`Design checks (${part.process ?? "auto"}): ${found.length} problem${found.length === 1 ? "" : "s"}. auto_fix_for_process (or fix_design_issue for one) repairs the ones marked fixable.`);
    for (const i of found.slice(0, 3)) lines.push(`- ${clip(i.say, 150) ?? i.title}${i.fix ? ` (fixable: ${i.fix})` : ""}`);
  } else if (part.steps.length && part.issues) lines.push("Design checks: all pass.");
  const p = tab.pointer;
  if (p) {
    lines.push(`The mouse is on: ${p.desc} at (${p.point.map((v) => num(v, 1)).join(", ")}) mm. Selected: ${p.selectedFaces} face${p.selectedFaces === 1 ? "" : "s"}, ${p.selectedEdges} edge${p.selectedEdges === 1 ? "" : "s"}.`);
  } else {
    lines.push("The mouse is not on the part and nothing is selected.");
  }
  lines.push('When the user says "this", "here", "these" or "that face", call the Spoken Parts tool with face, where or edges set to "pointer". The app resolves it; never ask for coordinates.');
  const text = lines.join("\n");
  return text.length <= 2000 ? text : `${text.slice(0, 1999)}…`;
}
