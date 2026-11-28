// A Command in a few short words, for the chips under the command bar:
// the person sees how their sentence was understood before they see the part.

import { materialName, TABLET_WIDTH } from "../core/describe";
import { num } from "../core/numbers";
import { KITS } from "../core/standards";
import type { Command, EdgeTarget, FaceTarget, FeatureTarget, Where } from "../core/types";

const n = (v: number) => num(v, 2);

function where(w: Where): string {
  switch (w.at) {
    case "pointer":
      return "at pointer";
    case "center":
      return "centre";
    case "corners":
      return w.inset !== undefined ? `corners, ${n(w.inset)} in` : "corners";
    case "xy":
      return `X ${n(w.x)}, Y ${n(w.y)}`;
  }
}

function face(f: FaceTarget): string {
  return f === "pointer" ? "this face" : `${f} face`;
}

function edges(e: EdgeTarget): string {
  const names: Record<string, string> = { pointer: "these edges", all: "all edges", vertical: "corners", top: "top edges", bottom: "bottom edges", holes: "hole edges", outline: "outer edges" };
  return names[e] ?? `${e} edges`;
}

function target(t: FeatureTarget | undefined): string | null {
  if (!t) return null;
  if (t.by === "last") return "last step";
  if (t.by === "step") return `step ${t.step}`;
  // "this": the step that made whatever the mouse points at.
  if (t.by !== "kind") return "this";
  const word = t.kind === "cpattern" ? "pattern" : t.kind;
  return t.all ? `all ${word}s` : `the ${word}`;
}

function kitName(key: string | undefined): string | null {
  if (!key) return null;
  return KITS.find((k) => k.key === key)?.name ?? key;
}

const SHAPE = { plate: "plate", lbracket: "L-bracket", disc: "disc", stand: "stand" } as const;
const QUESTION = { mass: "weight", size: "size", fit: "fit", wall: "thinnest wall", volume: "volume", holes: "hole count", summary: "summary", parameters: "parameters" } as const;
const PROCESS = { fdm: "3D printing", laser: "laser cutting", cnc: "CNC milling" } as const;

export function chipsFor(c: Command): string[] {
  const out: (string | null | undefined | false)[] = [];
  switch (c.type) {
    case "create": {
      out.push(c.shape === "stand" ? (c.device === "tablet" || (c.width ?? 0) >= TABLET_WIDTH ? "tablet stand" : "phone stand") : SHAPE[c.shape]);
      const dims =
        c.shape === "stand"
          ? [c.length !== undefined ? `${n(c.length)} deep` : null, c.width !== undefined ? `${n(c.width)} wide` : null, c.angle !== undefined ? `${n(c.angle)}°` : null, c.thickness !== undefined ? `${n(c.thickness)} thick` : null]
          : c.shape === "disc"
          ? [c.diameter !== undefined ? `Ø${n(c.diameter)}` : null, c.thickness !== undefined ? `${n(c.thickness)} thick` : null]
          : c.shape === "lbracket"
            ? [
                c.length !== undefined && c.height !== undefined ? `${n(c.length)} × ${n(c.height)}` : c.length !== undefined ? `${n(c.length)} long` : null,
                c.width !== undefined ? `${n(c.width)} wide` : null,
                c.thickness !== undefined ? `${n(c.thickness)} thick` : null,
              ]
            : [
                c.length !== undefined && c.width !== undefined ? `${n(c.length)} × ${n(c.width)}` : c.length !== undefined ? `${n(c.length)} long` : null,
                c.thickness !== undefined ? `${n(c.thickness)} thick` : null,
              ];
      out.push(...dims);
      if (c.holes) {
        const count = c.holes.count ?? (c.shape === "disc" ? 1 : 4);
        const size = c.holes.spec ?? (c.holes.dia !== undefined ? `Ø${n(c.holes.dia)}` : null);
        out.push(`${count} ${size ? `${size} ` : ""}hole${count === 1 ? "" : "s"}`);
      }
      break;
    }
    case "extrude":
      out.push(c.dist < 0 ? "cut" : "extrude", `${n(Math.abs(c.dist))} mm`, face(c.face));
      break;
    case "hole":
      out.push(
        "hole",
        c.spec ? `${c.spec} ${c.fit === "tap" ? "tapped" : c.fit === "close" ? "close fit" : "clearance"}` : c.dia !== undefined ? `Ø${n(c.dia)}` : "same size as last",
        c.cbore && "counterbore",
        c.depth !== undefined ? `${n(c.depth)} deep` : null,
        where(c.where),
      );
      break;
    case "slot":
      out.push(
        "slot",
        c.len !== undefined && c.wid !== undefined ? `${n(c.len)} × ${n(c.wid)}` : c.len !== undefined ? `${n(c.len)} long` : null,
        c.ang ? `${n(c.ang)}°` : null,
        c.depth !== undefined ? `${n(c.depth)} deep` : null,
        where(c.where),
      );
      break;
    case "pocket":
      out.push(
        c.depth === 0 ? "cutout" : "pocket",
        c.w !== undefined && c.h !== undefined ? `${n(c.w)} × ${n(c.h)}` : null,
        c.depth ? `${n(c.depth)} deep` : null,
        c.r ? `R${n(c.r)}` : null,
        where(c.where),
      );
      break;
    case "pattern":
      out.push("pattern", `${c.nx} × ${c.ny}`, c.dx !== undefined ? (c.dy !== undefined && c.dy !== c.dx ? `${n(c.dx)} × ${n(c.dy)} spacing` : `${n(c.dx)} spacing`) : "even spacing", target(c.target));
      break;
    case "cpattern":
      out.push("circular pattern", `${c.n} around`, target(c.target));
      break;
    case "fillet":
      // "Round off the corners a bit": the session picks the size, so there is no number to show.
      out.push("fillet", c.auto ? "auto size" : `R${n(c.r)}`, edges(c.edges));
      break;
    case "chamfer":
      out.push("chamfer", `${n(c.d)} mm`, edges(c.edges));
      break;
    case "kit":
      if (c.what === "grid") out.push("hole grid", kitName(c.kit) ?? "current kit", face(c.face ?? "pointer"));
      else out.push(c.what === "nema17" ? "NEMA 17 mount" : "NEMA 23 mount", where(c.where));
      break;
    case "edit":
      out.push(
        "change",
        target(c.target),
        c.param,
        c.spec ?? (c.value !== undefined ? `to ${n(c.value)}` : c.delta !== undefined ? `${c.delta > 0 ? "+" : "−"}${n(Math.abs(c.delta))}` : null),
      );
      break;
    case "resize":
      out.push("resize", c.dim, c.value !== undefined ? `to ${n(c.value)}` : c.delta !== undefined ? `${c.delta > 0 ? "+" : "−"}${n(Math.abs(c.delta))}` : null);
      break;
    case "delete":
      out.push("delete", target(c.target));
      break;
    case "move":
      // "Move that hole here" goes to a place, not by a distance.
      out.push("move", target(c.target), c.to ? where(c.to) : `${n(c.dist)} ${c.dir}`);
      break;
    case "mirror":
      out.push("mirror", c.target ? target(c.target) : "the object", c.axis === "x" ? "left to right" : "front to back");
      break;
    case "rotate":
      out.push("rotate", c.target ? target(c.target) : "the part", `${n(c.deg)}°`, c.target ? null : `about ${(c.axis ?? "z").toUpperCase()}`);
      break;
    case "undo":
      out.push("undo", (c.n ?? 1) > 1 ? `${c.n} steps` : null);
      break;
    case "redo":
      out.push("redo", (c.n ?? 1) > 1 ? `${c.n} steps` : null);
      break;
    case "goto":
      out.push("go back", c.before ? `before the ${c.before}` : c.step !== undefined ? `to step ${c.step}` : null);
      break;
    case "reset":
      out.push("start over");
      break;
    case "view":
      out.push("view", c.view);
      break;
    case "display":
      if (c.mode === "dimensions" || c.mode === "grid") out.push(c.mode, c.on === undefined ? "toggle" : c.on ? "on" : "off");
      else out.push("display", c.mode === "xray" ? "x-ray" : c.mode);
      break;
    case "section":
      out.push("section", c.on ? `along ${(c.axis ?? "x").toUpperCase()}` : "off");
      break;
    case "zoom":
      out.push("zoom", c.dir);
      break;
    case "spin":
      out.push("spin", c.on ? "on" : "off");
      break;
    case "orbit":
      out.push("turn view", c.dir, `${n(c.deg ?? 45)}°`);
      break;
    case "inspect":
      out.push("ask", QUESTION[c.q], c.material ? materialName(c.material) : null, c.bed?.length ? `bed ${c.bed.map(n).join(" × ")}` : null);
      break;
    case "material":
      out.push("material", materialName(c.material));
      break;
    case "kitset":
      out.push("kit", kitName(c.kit));
      break;
    case "export":
      out.push("export", ...c.formats.map((f) => f.toUpperCase()), c.send ? `to ${c.send}` : null);
      break;
    case "select":
      out.push("select", c.what === "clear" ? "nothing" : edges(c.what));
      break;
    case "check":
      out.push("check the design", c.process ? `for ${PROCESS[c.process]}` : null);
      break;
    case "fix":
      out.push("fix", c.all ? "everything" : c.rule ? c.rule.replace(/_/g, " ") : "the worst issue");
      break;
    case "process":
      out.push("make by", PROCESS[c.process]);
      break;
    case "param":
      out.push("set", c.name.replace(/_/g, " "), c.value !== undefined ? `to ${n(c.value)}` : c.delta !== undefined ? `${c.delta > 0 ? "+" : "−"}${n(Math.abs(c.delta))}` : null);
      break;
    case "adopt":
      out.push("import", c.name ?? "a part", `${c.features.length} steps`);
      break;
    case "snapshot":
      out.push("picture", c.view ? `from the ${c.view}` : "of this view");
      break;
  }
  return out.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
}

/** True when the command's meaning depended on where the mouse was. */
export function usesPointer(c: Command): boolean {
  switch (c.type) {
    case "hole":
    case "slot":
    case "pocket":
      return c.where.at === "pointer";
    case "kit":
      return c.what === "grid" ? (c.face ?? "pointer") === "pointer" : c.where.at === "pointer";
    case "extrude":
      return c.face === "pointer";
    case "fillet":
    case "chamfer":
      return c.edges === "pointer";
    case "edit":
    case "delete":
    case "move":
    case "rotate":
    case "mirror":
    case "pattern":
    case "cpattern":
      // "delete this", "make this hole M5": the step under the mouse.
      return (c.target as { by: string } | undefined)?.by === "pointer";
    default:
      return false;
  }
}

/** The few characters shown next to the ripple where a change landed. */
export function flashLabel(c: Command): string | undefined {
  switch (c.type) {
    case "hole":
      return c.spec ?? (c.dia !== undefined ? `Ø${n(c.dia)}` : undefined);
    case "extrude":
      return `${c.dist > 0 ? "+" : "−"}${n(Math.abs(c.dist))}`;
    case "fillet":
      return c.auto ? "fillet" : `R${n(c.r)}`;
    case "chamfer":
      return `C${n(c.d)}`;
    case "slot":
      return "slot";
    case "pocket":
      return c.depth === 0 ? "cutout" : "pocket";
    default:
      return undefined;
  }
}
