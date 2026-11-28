// The VoiceOS face of Spoken Parts: the agent tools, the fast intents, the
// speech vocabulary and the manifest that declares them. One file, so the
// manifest VoiceOS reads, the MCP server that answers, and the tests can never
// disagree. Pure TypeScript: no Node or browser APIs.

import { findProcess } from "./dfm";
import { lintProcessOf, toProcess } from "./linter";
import { wordsToDigits } from "./numbers";
import { findKit, findMaterial, KITS, MATERIALS, METRIC } from "./standards";
import type {
  BaseDim,
  Axis,
  Command,
  EdgeTarget,
  ExportFormat,
  OnIds,
  FaceTarget,
  FeatureKind,
  FeatureTarget,
  HoleFit,
  InspectQuestion,
  OrbitDir,
  IssueRule,
  Process,
  ViewName,
  Where,
} from "./types";

// ------------------------------------------------------------------ schema types

export interface JsonProp {
  type: "string" | "number" | "integer" | "boolean";
  description: string;
  enum?: string[];
  minimum?: number;
  maximum?: number;
}

export interface ToolInputSchema {
  type: "object";
  properties: Record<string, JsonProp>;
  required?: string[];
}

/** A VoiceOS confirmation view (UI block tree). Only the export tool has one. */
export interface UiView {
  schemaVersion: 1;
  root: Record<string, unknown>;
}

export interface ToolDef {
  name: string;
  title: string;
  description: string;
  inputSchema: ToolInputSchema;
  confirmation?: UiView;
}

export type ToolArgs = Record<string, unknown>;

/**
 * What a tool call turns into. `commands` go to the hub as structured
 * commands; `text` is sent as raw words for the browser to parse; `state`
 * needs no command at all, only the hub's status.
 */
export type ToolPlan =
  | { kind: "commands"; commands: Command[] }
  | { kind: "text"; text: string }
  | { kind: "state" }
  | { kind: "open" };

export interface IntentSlot {
  type: "string" | "number" | "enum";
  required?: boolean;
  values?: string[];
  examples?: string[];
}

export interface IntentDef {
  name: string;
  tool: string;
  description: string;
  utterances: { en: string[] };
  slots?: Record<string, IntentSlot>;
  fixedArgs?: Record<string, string | number | boolean>;
  response: { en: string };
}

// ------------------------------------------------------------------ vocabulary

const SHAPES = ["plate", "l_bracket", "disc", "phone_stand"] as const;
const PROCESS_NAMES = ["3d_print", "laser", "cnc"] as const;
/** The hardware linter's names for the three ways of making a part (src/core/linter.ts). */
const LINT_NAMES = ["3d_print", "laser_cut", "cnc"] as const;
const ISSUES = ["worst", "all", "tip_over", "flex", "thin_wall", "hole_edge", "hole_fit", "small_hole", "sharp_corner", "narrow_slot", "flat_only"] as const;
const FACES = ["pointer", "top", "bottom", "front", "back", "left", "right"] as const;
const EDGES = ["pointer", "all", "vertical", "outline", "top", "bottom", "holes"] as const;
const FITS = ["clearance", "close", "tap"] as const;
const VIEWS = ["top", "bottom", "front", "back", "left", "right", "iso", "flip", "fit"] as const;
const LOOK_VIEWS = ["iso", "top", "bottom", "front", "back", "left", "right"] as const;
const DISPLAYS = ["shaded", "wireframe", "xray", "dimensions", "grid"] as const;
const QUESTIONS = ["mass", "size", "fit", "wall", "volume", "holes", "summary", "parameters"] as const;
const DIMENSIONS = ["length", "width", "thickness", "height", "diameter"] as const;
const FORMATS = ["stl", "step", "dxf"] as const;
const EDIT_PARAMS = ["radius", "diameter", "depth", "distance", "length", "width", "thickness", "spacing", "count", "size", "height", "inset", "angle", "rows", "columns"] as const;
const EDIT_FEATURES = ["last", "pointer", "hole", "slot", "pocket", "fillet", "chamfer", "pattern", "extrude", "grid", "script", "rotate"] as const;
// "This hole", "delete this": the step that made the face or edge under the cursor. The app resolves it.
const POINTED: FeatureTarget = { by: "pointer" };
const STEP_KINDS = ["hole", "slot", "pocket", "fillet", "chamfer", "pattern", "extrude", "grid", "script", "rotate"] as const;
const AXES = ["x", "y", "z"] as const;
const ORBIT_DIRS = ["left", "right", "up", "down"] as const;
const ROTATE_TARGETS = ["part", "pointer", "last", "slot", "pocket", "object"] as const;
const KIT_KEYS = KITS.map((k) => k.key);
const MATERIAL_KEYS = MATERIALS.map((m) => m.key);
const SCREW_SIZES = Object.keys(METRIC);

const MM = "Millimetres; convert inches or centimetres first.";
const POINTER =
  '"pointer" means whatever the user is pointing at or has selected in the Spoken Parts tab (what they call "this", "here" or "these"). The app resolves it, so never ask for coordinates.';

const str = (description: string, values?: readonly string[]): JsonProp => (values ? { type: "string", description, enum: [...values] } : { type: "string", description });
const num = (description: string): JsonProp => ({ type: "number", description });
const int = (description: string, minimum: number, maximum: number): JsonProp => ({ type: "integer", description, minimum, maximum });
const bool = (description: string): JsonProp => ({ type: "boolean", description });
const FACE_ID = (what: string): JsonProp =>
  int(`Instead of pointing: the id of the face ${what}, from get_part_state. Ids change after every change to the part, so read the part again first. Leave out when the user points or names a side.`, 0, 100000);

// ------------------------------------------------------------------ tools

export const TOOLS: ToolDef[] = [
  {
    name: "create_part",
    title: "New part",
    description:
      'Start a new part in the Spoken Parts CAD app: a flat plate, an L-bracket or a disc, optionally with screw holes. Use when the user says things like "start a plate 96 by 64, 3 thick", "make me an L-bracket with four M4 holes", "new disc 60 across, 4 thick" or "begin a new part". A part already open is kept on the parts shelf, never thrown away. All lengths are millimetres: convert inches and centimetres before calling.',
    inputSchema: {
      type: "object",
      properties: {
        shape: str('The base shape: "plate" (flat rectangle), "l_bracket" (two legs at a right angle), "disc" (round plate) or "phone_stand" (a desk stand for a phone or tablet: a base, a front lip and a leaning back rest; every size has a default, so "make me a phone stand" needs no numbers; width 140 or more makes it a tablet stand).', SHAPES),
        angle: num("Phone stand only: how far the back rest leans, in degrees up from the desk. 90 is upright, 65 is the default."),
        length: num(`Plate: size along X, the first number people say. L-bracket: length of the base leg. ${MM}`),
        width: num(`Plate: size along Y, the second number. L-bracket: how wide the bracket is. ${MM}`),
        thickness: num(`Material thickness. ${MM} Leave out to use the app default.`),
        height: num(`L-bracket only: height of the upright leg. ${MM}`),
        diameter: num(`Disc only: outer diameter. ${MM}`),
        hole_count: int('How many screw holes to add straight away, e.g. 4 for "with four M4 holes". Leave out for no holes.', 1, 64),
        screw_size: str('Screw size for those holes, e.g. "M4". Only with hole_count.'),
        hole_diameter: num("Plain hole diameter in millimetres, when the user gave a diameter and not a screw size. Only with hole_count."),
      },
      required: ["shape"],
    },
  },
  {
    name: "extrude_face",
    title: "Extrude or cut a face",
    description:
      'Push or pull one face of the part in Spoken Parts: add material outward, or cut down into it. Use when the user says "extrude this 20", "pull this up 5", "raise the top 10", "cut this 2 deep" or "push this in 3". Distance is millimetres.',
    inputSchema: {
      type: "object",
      properties: {
        distance: num(`How far to move the face. Positive adds material, negative cuts into the part. ${MM}`),
        mode: str('"extrude" adds material, "cut" removes it. Set "cut" when the user says cut, push in, sink or deep; then the sign of distance does not matter.', ["extrude", "cut"]),
        face: str(`Which face. ${POINTER} Default "pointer". Use a named side only when the user names one ("the top face").`, FACES),
        these: bool('True when the user said "these" or "those": what they selected wins over what is under the cursor. False when they said "this" or "that": what is under the cursor wins. Leave out otherwise.'),
        face_id: FACE_ID("to push or pull"),
      },
      required: ["distance"],
    },
  },
  {
    name: "add_hole",
    title: "Add a hole",
    description:
      'Drill a hole, or holes, in the part in Spoken Parts, sized by screw (M3, M4, M5 ...) or by diameter. Use when the user says "hole here, M4", "put a 5 mil hole here", "add M3 holes in the corners", "tapped M3 hole in the center" or "counterbored M5 hole here". Give screw_size or metric_size or diameter.',
    inputSchema: {
      type: "object",
      properties: {
        screw_size: str(`Metric screw the hole is for, e.g. "M4". One of ${SCREW_SIZES.join(", ")}.`),
        metric_size: num('The same screw size as a bare number: 4 for M4, 2.5 for M2.5. Use this or screw_size, not both.'),
        diameter: num(`Hole diameter for a plain hole with no screw size. ${MM}`),
        fit: str('"clearance" (default, the screw passes through), "close" (snug) or "tap" (to cut a thread). Only with a screw size.', FITS),
        counterbore: bool("True to recess a socket head cap screw (counterbored hole). Needs a screw size."),
        depth: num("Depth in millimetres for a blind hole. Leave out for a hole that goes all the way through."),
        where: str(`Where the hole goes: "pointer", "center" of the part, "corners" (one in each corner) or "xy" (with x and y). ${POINTER} Default "pointer".`, ["pointer", "center", "corners", "xy"]),
        x: num('With where "xy": X position in millimetres from the centre of the part.'),
        y: num('With where "xy": Y position in millimetres from the centre of the part.'),
        inset: num('With where "corners": how far in from the edges, in millimetres.'),
        face_id: FACE_ID('to drill into; the hole goes at its centre unless where is "xy"'),
      },
    },
  },
  {
    name: "add_cutout",
    title: "Add a slot or pocket",
    description:
      'Cut a slot (a long rounded opening) or a rectangular pocket or window into the part in Spoken Parts. Use when the user says "slot here 20 by 5", "add a 30 by 12 pocket 2 deep in the center", "cut a window 40 by 20 here" or "vertical slot here 15 long 4 wide". Sizes are millimetres.',
    inputSchema: {
      type: "object",
      properties: {
        kind: str('"slot" for a rounded slot, "pocket" for a rectangular pocket, "cutout" for a rectangular opening cut all the way through (a window).', ["slot", "pocket", "cutout"]),
        length: num(`Slot: overall length. Pocket: size along X. ${MM}`),
        width: num(`Slot: width. Pocket: size along Y. ${MM}`),
        angle: num("Slot only: rotation in degrees. 0 runs along X, 90 is vertical."),
        depth: num("How deep to cut, in millimetres. Leave out for the app default."),
        through: bool('True to cut all the way through (a "cutout" or "window").'),
        corner_radius: num("Pocket only: corner radius in millimetres."),
        where: str(`Where it goes: "pointer", "center" of the part or "xy" (with x and y). ${POINTER} Default "pointer".`, ["pointer", "center", "xy"]),
        x: num('With where "xy": X position in millimetres from the centre of the part.'),
        y: num('With where "xy": Y position in millimetres from the centre of the part.'),
        face_id: FACE_ID("to cut into; it goes at its centre"),
      },
      required: ["kind"],
    },
  },
  {
    name: "pattern_feature",
    title: "Pattern a feature",
    description:
      'Repeat a hole, slot, pocket or an object made with run_script in a grid or around a circle in Spoken Parts, or mirror an object across the middle of the part. Use when the user says "pattern that hole 4 by 3 at 8 mil spacing", "repeat it 5 times 10 apart", "array the slot 3 by 2", "pattern that 6 times around the center", "put four of those bosses 30 apart" or "mirror the gusset to the other side". Spacing is millimetres. An object\'s copies belong to the object: they move, turn and change with it.',
    inputSchema: {
      type: "object",
      properties: {
        count_x: int('Copies along X, counting the original: the first number in "4 by 3".', 1, 100),
        count_y: int('Copies along Y, counting the original: the second number in "4 by 3". Leave out for a single row.', 1, 100),
        spacing_x: num("Distance between copies along X, centre to centre, in millimetres. Used for both directions when spacing_y is left out."),
        spacing_y: num("Distance between copies along Y, in millimetres, when it differs from spacing_x."),
        circular_count: int("For a circular pattern: how many copies around the centre of the part. Leave out for a grid.", 2, 100),
        feature: str(
          'What to repeat: "last" (the most recent step when it is an object, else the most recent hole, slot or pocket; default), "pointer" (the one the user is pointing at: "pattern this"), "object" (the most recent object made with run_script) or the most recent "hole", "slot" or "pocket".',
          ["last", "pointer", "object", "hole", "slot", "pocket"],
        ),
        mirror: str('Instead of a pattern: a mirrored copy of an object across the middle of the part. "x" mirrors it left to right (across X = 0), "y" front to back (across Y = 0). Saying it again takes the copy away. Objects made with run_script only.', ["x", "y"]),
        step: int("Or the step number of the feature to repeat, as shown in the step list.", 1, 500),
      },
    },
  },
  {
    name: "round_edges",
    title: "Fillet or chamfer edges",
    description:
      'Round edges with a fillet or bevel them with a chamfer in Spoken Parts. Use when the user says "fillet these, 2 mil", "round the corners 4", "chamfer all the edges half a mil", "break the top edges 1" or "fillet this 3". Size is millimetres.',
    inputSchema: {
      type: "object",
      properties: {
        kind: str('"fillet" rounds the edge, "chamfer" cuts it at an angle.', ["fillet", "chamfer"]),
        size: num(`Fillet radius or chamfer distance. ${MM}`),
        edges: str(
          `Which edges: "pointer", "all", "vertical" (the outer corners of the outline; what people call "the corners"), "outline" (the outer edges all round), "top", "bottom" or "holes" (hole rims). ${POINTER} Default "pointer".`,
          EDGES,
        ),
        these: bool('True when the user said "these" or "those": what they selected wins over what is under the cursor. False when they said "this" or "that": what is under the cursor wins. Leave out otherwise.'),
        edge_ids: str("Instead of pointing: the ids of the edges to round, from get_part_state, comma separated, e.g. \"4, 9, 12\". Ids change after every change to the part, so read the part again first. Leave out when the user points or names a group of edges."),
      },
      required: ["kind", "size"],
    },
  },
  {
    name: "add_kit_holes",
    title: "Add kit holes or a motor mount",
    description:
      'Add a standard hole layout in Spoken Parts: the hole grid of a robotics build system (goBILDA, REV, TETRIX) across a face, or the bolt pattern and bore of a NEMA 17 or NEMA 23 stepper motor. Use when the user says "add the goBILDA grid", "fill this with kit holes", "REV hole pattern on top" or "NEMA 17 mount here".',
    inputSchema: {
      type: "object",
      properties: {
        what: str('"grid" for a build-system hole grid over a whole face, "nema17" or "nema23" for a stepper motor mount.', ["grid", "nema17", "nema23"]),
        kit: str(`Grid only: which build system. One of ${KIT_KEYS.join(", ")}. Leave out to use the kit already set in the app.`, KIT_KEYS),
        where: str(`Motor mount only: "pointer", "center" of the part or "xy" (with x and y). ${POINTER} Default "pointer".`, ["pointer", "center", "xy"]),
        x: num('With where "xy": X position in millimetres from the centre of the part.'),
        y: num('With where "xy": Y position in millimetres from the centre of the part.'),
        face: str(`Grid only: which face gets the grid. ${POINTER} Default "pointer".`, FACES),
        face_id: FACE_ID("that gets the grid or the motor mount"),
      },
      required: ["what"],
    },
  },
  {
    name: "edit_feature",
    title: "Change a step",
    description:
      'Change something already on the part in Spoken Parts: edit a number of an earlier step, resize the base, delete a step or move a feature or an object made with run_script. Use when the user says "make it 10 longer", "change the thickness to 5", "make that hole M5", "change the fillet radius to 3", "make step 2 deeper by 1", "delete the last one", "delete this", "get rid of that", "make this hole M5", "remove the chamfer" or "move that hole left 5", "move the boss 10 right", "raise the rib 2". With no number ("make it thicker", "make that hole bigger", "a bit shorter") send bigger true or false and no value: the app picks a sensible step and says the new size. Numbers are millimetres.',
    inputSchema: {
      type: "object",
      properties: {
        action: str(
          '"change" edits a number of a step (needs value, delta or screw_size). "resize" changes the overall size of the part (needs dimension plus value or delta); the overall length, width, thickness or height is always "resize", even when the user says change or set. "delete" removes a step. "move" shifts a feature (needs direction and distance).',
          ["change", "resize", "delete", "move"],
        ),
        step: int("The step number as shown in the step list. Leave out to pick by feature instead.", 1, 500),
        // No enum on purpose: "this hole" has to reach the tool whole, as the pointed step that is a hole.
        feature: str(
          `Which step when no step number is given: "last" (most recent step; default), "pointer" (the step that made what the user is pointing at or has selected: "this"), "this hole" (the pointed hole), or the most recent step of a kind: ${EDIT_FEATURES.filter((f) => f !== "last" && f !== "pointer").join(", ")}.`,
        ),
        all: bool("True to act on every step of that kind (for example delete all the holes)."),
        parameter: str('With "change": which number to change. Leave out when the step has only one obvious number.', EDIT_PARAMS),
        value: num('With "change" or "resize": the new value in millimetres (degrees for an angle, a plain number for a count).'),
        delta: num('With "change" or "resize": how much to add; negative to take away. "10 longer" is 10, "2 thinner" is -2.'),
        screw_size: str('With "change" on a hole: the new screw size, e.g. "M5".'),
        script_param: str('With "change" on a script step: the name of one of its params, as get_part_state lists them (for example "rib_height"). Give the step number too.'),
        dimension: str('With "resize": which base dimension. Longer or shorter is "length", wider or narrower is "width", thicker or thinner is "thickness", taller is "height".', DIMENSIONS),
        direction: str('With "move": which way, as seen from above ("up" is toward the back, "down" toward the front). "raise" and "lower" move an object made with run_script up or down along Z.', ["left", "right", "up", "down", "raise", "lower"]),
        distance: num('With "move": how far, in millimetres.'),
        bigger: bool('With "change" or "resize" when the user gave no number: true for bigger, longer, wider, thicker, taller or deeper ("make it thicker"); false for smaller, shorter, narrower or thinner. Leave out value and delta then.'),
      },
    },
  },
  {
    name: "rotate_part",
    title: "Rotate the part",
    description:
      'Turn the part itself in Spoken Parts (not just the view): the whole part about the X, Y or Z axis through its middle, set back down centred and resting on the ground; an object made with run_script turned about its own middle; or a slot or pocket spun in place on its face. The turn is a step of its own: it reruns when an earlier step changes, edit_feature changes its angle, and history undoes it. Use when the user says "rotate the part 90 degrees", "turn it 45 clockwise", "rotate it 90 about X", "lay it on its side", "stand it up on end", "rotate the slot 30 degrees", "turn this pocket 90" or "rotate the gusset 90". To only look from another side, use set_view instead.',
    inputSchema: {
      type: "object",
      properties: {
        degrees: num('How far to turn, in degrees. Positive is counterclockwise looking down the axis from its positive end (from above, for Z); negative, or direction "clockwise", turns the other way. "Lay it on its side" is 90 about X; "stand it up on end" is 90 about Y.'),
        axis: str('The axis to turn about: "z" (default; up, so it turns flat on the ground), "x" (along the length: tips it forward or back) or "y" (along the width: tips it left or right). For the whole part or an object; a slot or pocket only turns about z.', AXES),
        direction: str('"counterclockwise" (default) or "clockwise", looking down the axis from its positive end. Leave out when degrees already carries the sign.', ["counterclockwise", "clockwise"]),
        feature: str(`What to turn: "part" (the whole part; default), "object" (the newest object made with run_script), "pointer" (the object, slot or pocket the user points at: "rotate this"), "last" (the newest step) or the newest "slot" or "pocket". ${POINTER}`, ROTATE_TARGETS),
        step: int("Or the step number of the object, slot or pocket to turn, as shown in the step list.", 1, 500),
      },
      required: ["degrees"],
    },
  },
  {
    name: "history",
    title: "Undo, redo or go back",
    description:
      'Step through the history of the part in Spoken Parts: undo, redo, jump back to an earlier step, or clear the part and start over. Use when the user says "undo", "undo that twice", "redo", "go back to step 3", "go back to before the fillet" or "start over". Instant, and itself undoable.',
    inputSchema: {
      type: "object",
      properties: {
        action: str('"undo", "redo", "go_to_step" (needs step), "go_before" (needs kind or step) or "start_over" (clear the part).', ["undo", "redo", "go_to_step", "go_before", "start_over"]),
        count: int("With undo or redo: how many times. Default 1.", 1, 100),
        step: int("With go_to_step: the step number to roll back to. With go_before: roll back to just before this step.", 0, 500),
        kind: str('With go_before: the kind of step to go back to just before, e.g. "fillet".', STEP_KINDS),
      },
      required: ["action"],
    },
  },
  {
    name: "set_view",
    title: "Change the view",
    description:
      'Change how the part is shown in Spoken Parts without changing the part: camera view, turning the view by an angle, display style, section cut, zoom or turntable spin. Use when the user says "top view", "show me the front", "flip it over", "rotate the view 45 to the left", "turn the camera 90 right", "tilt the view up", "zoom to fit", "wireframe", "x-ray", "show dimensions", "section through the middle", "zoom in" or "spin it". Give at least one of view, rotate, display, section, zoom or spin. To turn the part itself, use rotate_part.',
    inputSchema: {
      type: "object",
      properties: {
        view: str('Camera view. "iso" is the default 3D view, "flip" turns the part over, "fit" zooms to show the whole part.', VIEWS),
        rotate: str('Turn the view around the part, the way the part should turn on screen: "left" or "right" about the vertical, "up" (its near side comes up, so more of the underside shows) or "down" (more of the top shows). Applied after view.', ORBIT_DIRS),
        degrees: num("With rotate: how far, in degrees. Leave out for 45."),
        display: str('Display style: "shaded" (normal), "wireframe" or "xray" (see-through); or the "dimensions" or "grid" overlay.', DISPLAYS),
        show: bool('With display "dimensions" or "grid": true to show it (default), false to hide it.'),
        section: str('"on" cuts the view open to show the inside, "off" shows the whole part again.', ["on", "off"]),
        section_axis: str('With section "on": the cut direction. "x" (default) cuts across the length, "y" across the width, "z" through the thickness.', ["x", "y", "z"]),
        zoom: str('"in" or "out", one step.', ["in", "out"]),
        spin: str('"on" starts a slow turntable spin, "off" stops it.', ["on", "off"]),
      },
    },
  },
  {
    name: "inspect_part",
    title: "Measure the part",
    description:
      'Measure the part in Spoken Parts and answer a question about it: weight in a material, overall size, whether it fits a printer bed or sheet, the thinnest wall, volume, or how many holes. Use when the user asks "how much does it weigh in aluminium", "how big is it", "will it fit on a 220 by 220 bed", "what is the smallest wall", "what is the volume" or "how many holes". Read only.',
    inputSchema: {
      type: "object",
      properties: {
        question: str('"mass" (weight), "size" (overall dimensions), "fit" (does it fit a bed or sheet), "wall" (thinnest wall), "volume", "holes" (hole count) or "summary" (everything).', QUESTIONS),
        material: str(`For mass: the material, e.g. ${MATERIAL_KEYS.slice(0, 6).join(", ")}. Leave out to use the material set in the app.`),
        bed_x: num('For fit: the bed or sheet size along X in millimetres, e.g. 220.'),
        bed_y: num("For fit: the bed or sheet size along Y in millimetres."),
        bed_z: num("For fit: the available height in millimetres, when it matters."),
      },
      required: ["question"],
    },
  },
  {
    name: "export_part",
    title: "Export the part",
    description:
      'Save the current Spoken Parts part to files on this computer: STL for 3D printing, STEP for CNC and other CAD, DXF for laser or waterjet cutting. Use when the user says "export the STL", "save it as a DXF", "export everything", "export it for the laser cutter" or "export the STEP and send it to the build channel". The result lists absolute file paths, a ready message and what to do next: to send or upload the files, attach those files with the user\'s Slack, Google Drive or Gmail tools in the same turn, posting the message with them.',
    inputSchema: {
      type: "object",
      properties: {
        formats: str('Which files to write, comma separated: any of stl, step, dxf. For example "stl" or "stl, dxf". "all" writes all three.'),
        destination: str('Where the user wants the files to end up, in their words, e.g. "the build channel on Slack". Leave out for a plain export.'),
        message: str("Only with destination: one short sentence to post with the files. Leave out to use the part's own summary."),
      },
      required: ["formats"],
    },
    confirmation: {
      schemaVersion: 1,
      root: {
        type: "card",
        title: "Export the part",
        children: [
          { type: "text", text: "Saves one file per format, named after the part (for example plate-96x64x3.stl), in the Spoken Parts folder in Documents.", variant: "caption", color: "muted" },
          { type: "textField", bind: "{{formats}}", label: "Formats", placeholder: "stl", required: true },
          { type: "textField", bind: "{{destination}}", label: "Send to (optional)", placeholder: "the build channel on Slack" },
          { type: "textField", bind: "{{message}}", label: "Message (optional)", placeholder: "The part's size, holes and weight" },
        ],
        footer: [
          {
            type: "actions",
            items: [
              { label: "Cancel", role: "cancel" },
              { label: "Export", role: "confirm", color: "accent" },
            ],
          },
        ],
      },
    },
  },
  {
    name: "check_design",
    title: "Check the design",
    description:
      'Check the part in Spoken Parts against physics and against the way it will be made, and say what is wrong with it: a stand that tips over when the screen is tapped, a back rest that wobbles, a wall too thin to print, a hole too close to an edge, inside corners a cutter cannot reach, a shape a laser cannot cut, a part too big for the bed. Use when the user says "check the design", "will it tip over", "is it printable", "check it for laser cutting", "is it strong enough", "what is wrong with it" or "is it ready to make". Each problem comes back with its measured numbers and, where there is one, the one-step repair that fix_design_issue applies. The app also runs these checks by itself after every change and names a new problem in the result of the tool that caused it. Read only.',
    inputSchema: {
      type: "object",
      properties: {
        process: str('How the part will be made: "3d_print" (FDM printing), "laser" (laser or waterjet cut from flat sheet) or "cnc" (milled). Leave out to keep the one already set; unset, it follows the material (plastics are printed, sheet goods laser cut, metals milled).', PROCESS_NAMES),
      },
    },
  },
  {
    name: "set_parameter",
    title: "Set a parameter",
    description:
      'Set one named number of the part in Spoken Parts and rebuild it. Every size of every step is a parameter with a name: length, width, thickness, height, diameter, and for a phone stand angle, lip and gap; later steps are numbered by kind, as in hole1_diameter, hole1_inset, slot1_width, pocket1_radius, fillet1_radius or pattern1_spacing. Use when the user says "set the angle to 60", "make the lip 15", "set hole 1 diameter to 5", "change the base depth to 110" or names a parameter from list_parameters. Give value or delta. Lengths are millimetres, angles degrees.',
    inputSchema: {
      type: "object",
      properties: {
        name: str('The parameter, e.g. "angle", "thickness" or "hole1_diameter". Everyday words for the base sizes also work ("lean", "wall", "base depth"). Use list_parameters when unsure.'),
        value: num("The new value: millimetres, degrees for an angle, a plain number for a count."),
        delta: num('How much to add instead; negative to take away. "5 more" is 5.'),
      },
      required: ["name"],
    },
  },
  {
    name: "fix_design_issue",
    title: "Fix a design problem",
    description:
      'Repair a problem that check_design found on the part in Spoken Parts, using the repair the app worked out from the numbers: lengthen the base so a stand stops tipping, thicken a wall, move a hole in from the edge, round the inside corners of a pocket, open up a hole too small to print. Use when the user says "fix it", "fix that", "fix the thin wall", "stop it tipping over" or "fix everything". One call is one undo, whatever it changed. Leave issue out to repair the worst problem.',
    inputSchema: {
      type: "object",
      properties: {
        issue: str('Which problem to repair: "worst" (default), "all" (every problem that has a repair), or one kind as named by check_design.', ISSUES),
      },
    },
  },
  {
    name: "lint_for_process",
    title: "Lint for a process",
    description:
      'The hardware linter: check the part in Spoken Parts against one way of making it and say exactly what fails. "3d_print" checks walls under 2.4 mm, holes nearer the edge than 1.5 times their diameter or 2 mm, and bolt holes without 0.25 mm clearance; "laser_cut" checks webs under 2.5 mm, holes and tab slots with no kerf allowance, and holes within 2.5 mm of the edge; "cnc" checks walls under 2 mm, inside corners sharper than a 3.175 mm endmill (R1.6) and holes within 2.5 mm of the edge. Switches the app to that process: failing faces glow red on the part. Use for "check this for 3D printing", "lint it for CNC", "switch to laser cutting", "can I mill this", "is it printable". Returns a report: passed, a summary to say aloud, and each issue with its rule and the fix auto_fix_for_process would apply. Read only.',
    inputSchema: {
      type: "object",
      properties: {
        process: str('How it will be made: "3d_print" (FDM printing), "laser_cut" (laser cut from 3 mm sheet) or "cnc" (3-axis milling, 3.175 mm endmill).', LINT_NAMES),
      },
      required: ["process"],
    },
  },
  {
    name: "auto_fix_for_process",
    title: "Auto-fix for a process",
    description:
      'Auto-Fix: apply every repair the hardware linter worked out for the part in Spoken Parts, rebuild it and lint it again, so it turns from red to green: thicken the wall to 3 mm, open bolt holes to clearance (M3 to 3.3), add laser kerf (+0.2 mm), move holes in from the edge, round inside corners to R2 for the cutter. Use for "fix it", "fix it for laser cutting", "auto-fix", "make it printable", "make it manufacturable for CNC". One call is one undo: "undo" brings the flawed part back to compare. Returns the issues before, the report after and every change applied.',
    inputSchema: {
      type: "object",
      properties: {
        process: str('Switch to this process first: "3d_print", "laser_cut" or "cnc". Leave out to fix for the process already chosen.', LINT_NAMES),
      },
    },
  },
  {
    name: "list_parameters",
    title: "List the parameters",
    description:
      'List every named parameter of the part in Spoken Parts with its value, unit, step and allowed range: everything set_parameter can change. Use when the user asks "what can I change", "list the parameters", "what are the dimensions of each step" or before set_parameter when the name is not known. Read only.',
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "look_at_part",
    title: "Look at the part",
    description:
      'Take a picture of the part as it is on screen in Spoken Parts and look at it: the view the user sees, dimension labels included, from the current camera or from a named side. Use when you need to see the shape to answer or to check your own work: "what does it look like", "does that look right", "show me the front", "take a picture of it", and after several changes before telling the user the part is done. The picture comes back as an image, and is also saved as a PNG in the Spoken Parts folder: the result gives its path, so it can be attached with the user\'s Slack, Google Drive or Gmail tools ("send a picture of it to the build channel"). The part itself is not changed.',
    inputSchema: {
      type: "object",
      properties: {
        view: str('Where to look from before the picture is taken: "iso" (the 3D view), "top", "bottom", "front", "back", "left" or "right". Leave out to keep the camera where the user has it.', LOOK_VIEWS),
      },
    },
  },
  {
    name: "get_part_state",
    title: "Read the part",
    description:
      'Read the part in Spoken Parts in numbers: every step with its values (sizes, positions, script params), the faces (id, side or normal, centre, size, area, which step made it), the edges (id, type, midpoint, length, groups such as outline or holes) and what the user is pointing at or has selected. Use when the user asks "what do I have so far", "what steps are there", "what am I pointing at", and before aiming a tool by face_id or edge_ids, or before writing a script that builds on the part. Not needed after every other tool: each result already includes the part\'s name, size and steps. For weight, fit, wall or hole count use inspect_part. Read only.',
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "run_cad_command",
    title: "Run a CAD command",
    description:
      'Run one or more CAD commands in Spoken Parts, written as plain English sentences the way the user would say them; the app\'s own parser reads them, and "then" joins several steps. Use when no other Spoken Parts tool fits, or for several steps at once: "set the material to steel", "use the goBILDA kit", "select all the top edges", "clear the selection", "start a plate 80 by 80 then fillet the corners 4". It understands new parts, extrudes and cuts, holes, slots, pockets, patterns, fillets, chamfers, kit holes, motor mounts, edits, undo and redo, views, measurements, exports, material, kit and selection. Also for repeating the last hole, slot, pocket or kit step where the user points ("another one here", "one more", "same again"), and for the parts shelf, where every part made earlier is kept ("list the parts", "open part 1", "next part", "previous part", "delete part 2"). The app also takes "make it thicker" or "make that hole bigger" with no number and picks the step itself. Keep the user\'s words when they fit; give real numbers only when the user did. If the result says the words were not understood, rephrase in those terms. Prefer the specific tools when one fits.',
    inputSchema: {
      type: "object",
      properties: {
        command: str('One or more plain English CAD sentences, joined with "then", e.g. "set the material to steel" or "fillet the corners 4 then export the stl". Keep "this", "here" and "these" as said; the app knows what the user is pointing at.'),
      },
      required: ["command"],
    },
  },
  {
    name: "look",
    title: "Look at the part",
    description:
      'Take a picture of the part in Spoken Parts and see it: the view on screen, or a standard view. Use when checking a result after a change, especially after run_script, and when the user asks "what does it look like", "show me", "does that look right" or "take a look from the top". Returns an image. Moves the camera only when a view is given. Read only.',
    inputSchema: {
      type: "object",
      properties: {
        view: str('A standard view to turn to first: "top", "bottom", "front", "back", "left", "right" or "iso". Leave out to see what is on screen now.', ["top", "bottom", "front", "back", "left", "right", "iso"]),
      },
    },
  },
  {
    name: "run_script",
    title: "Build with a script",
    description:
      [
        'Add an object to the part in Spoken Parts made by JavaScript code using the replicad CAD library (OpenCascade B-rep, the same kernel as every other step), or change the code of one made before. Use when no other Spoken Parts tool can make the shape: ribs, gussets, bosses, standoffs, lips, shells, revolved or lofted shapes, embossed or engraved text, or a whole new part of any shape, for example "add a gusset to the bracket", "put a 6 mm standoff on it", "make a round boss here 10 high", "engrave V2 on the top" or "make that rib taller and thinner".',
        "",
        'Objects. With mode "add" (the default) the code returns only the new body and Spoken Parts fuses it to the part; with mode "cut" it returns a body to cut away; mode "replace" returns the whole part (for a new part of any shape). An add or cut object stays its own thing: the user can point at it ("this"), get_part_state lists it under objects, edit_feature moves it (direction left, right, up, down, raise, lower) and changes its params, rotate_part turns it, pattern_feature repeats or mirrors it, and history undoes each change. So make one object per thing, and place it where it belongs in the code itself.',
        "",
        "Iterate. To change an object's shape, call run_script again with step set to its step number and the new code: it is rebuilt in place and keeps its moves, turns, copies and later steps. Do not add a second object on top of a wrong one. Call look after every change and fix what is off.",
        "",
        "The code is the body of a synchronous function (no async, no imports, no network) ending in return. In scope: every replicad export by its own name, base (the part so far, to measure; null when there is none), params (the numbers given below, by name), at (null, or { point, normal } of the spot given by where), and fuseAll and cutAll (below). Millimetres. Z is up and the part sits on Z = 0, centred on X and Y; get_part_state gives its size, so read it first to know where the top is.",
        "",
        "Replicad, as it works here:",
        '- 2D drawings, centred on the origin: drawRectangle(w, h), drawRoundedRectangle(w, h, r), drawCircle(r), drawPolysides(r, sides), draw([x, y]).lineTo([x, y]).lineTo([x, y]).close(), drawText("V2", { fontSize: 8 }) (the B612 font is loaded). Move one with .translate(dx, dy) or .rotate(degrees).',
        '- A drawing becomes a solid on a plane: drawing.sketchOnPlane("XY", z).extrude(h). "XY": drawing x is X, y is Y, extrudes up +Z from height z. "XZ": x is X, y is Z, extrudes toward -Y. "YZ": x is Y, y is Z, extrudes toward +X. A negative extrude goes the other way. sketchOnPlane("XZ").revolve() spins the profile about the Z axis. sketchRectangle(w, h, { origin: [x, y, z] }).loftWith(sketchCircle(r, { origin: [x, y, z2] })) lofts between two sketches.',
        "- Primitives: makeBox([x0, y0, z0], [x1, y1, z1]), makeCylinder(r, h, [x, y, z], [dx, dy, dz]) (base point, then direction; default up), makeSphere(r).",
        '- Solids: a.fuse(b), a.cut(b), a.intersect(b), .translate(dx, dy, dz), .rotate(degrees, [x, y, z], [dx, dy, dz]), .mirror("YZ"), .fillet(r, (e) => e.inDirection("Z")), .chamfer(d, (e) => e.inDirection("Z")), .shell(t, (f) => f.inPlane("XY", z)) (hollow, with that face open).',
        '- Examples (mode add unless said): a boss, return drawCircle(params.r).sketchOnPlane("XY", top).extrude(params.h); a rib standing on the top along X, return drawRectangle(params.len, params.h).translate(0, top + params.h / 2).sketchOnPlane("XZ").extrude(params.t).translate(0, params.t / 2, 0); embossed text, return drawText("V2", { fontSize: 8 }).sketchOnPlane("XY", top).extrude(0.8); engraved text (mode cut), return drawText("V2", { fontSize: 8 }).sketchOnPlane("XY", top).extrude(-1).',
        '- Watch out: translate, rotate, mirror, fuse, cut, fillet and shell free the shape they are called on, so use what they return and call .clone() on a shape you need twice ("This object has been deleted" means this).',
        "- Speed: a rebuild that runs past 20 seconds is stopped and nothing changes. Never fuse one piece at a time in a loop (s = s.fuse(piece)): each fuse redoes the whole growing shape. Push the pieces into an array and return fuseAll(pieces) (one pass, several times faster); cutAll(body, cutters) cuts many at once. Both free what they are given. For many identical things (posts, rods, ribs), make one as an object and repeat it with pattern_feature. Keep piece counts in the tens, not hundreds.",
        "",
        "Put the numbers the user may change later in params. On failure the error names the problem, often with the fix: fix the code and call again.",
      ].join("\n"),
    inputSchema: {
      type: "object",
      properties: {
        code: str('The function body, ending in return. With mode add or cut, return only the new body, e.g. return drawCircle(params.r).sketchOnPlane("XY", 4).extrude(params.h);'),
        mode: str('"add" (default): the code returns a body that is fused to the part, as an object. "cut": a body cut away from the part, as an object. "replace": the code returns the whole part (base.fuse(...), or a new shape), and is not an object. With step, leave out to keep the mode the step has.', ["add", "cut", "replace"]),
        step: int("To change an object or script made before: its step number. Its code is replaced and it is rebuilt in place, keeping its moves, turns and copies. name and params are kept unless given. Leave out to add a new step.", 1, 500),
        name: str('A short name for the step, shown in the step list, e.g. "gusset" or "standoffs".'),
        params: str('The numbers the code reads from params, as a JSON object of numbers, e.g. {"len": 30, "height": 12}. They can be changed later with edit_feature (script_param), and the step reruns.'),
        where: str(`Optional: the spot passed to the code as at. "pointer" (what the user points at), "center" of the part's main face, or "xy" (with x and y). Leave out when the code places everything itself. ${POINTER}`, ["pointer", "center", "xy"]),
        x: num('With where "xy": X position in millimetres from the centre of the part.'),
        y: num('With where "xy": Y position in millimetres from the centre of the part.'),
        face_id: FACE_ID("whose centre is the spot passed as at"),
      },
      required: ["code"],
    },
  },
  {
    name: "open_app",
    title: "Open Spoken Parts",
    description: 'Open the Spoken Parts CAD app in a browser tab, unless a tab is already open. Use when the user asks for Spoken Parts itself: "open Spoken Parts", "start Spoken Parts", "show me Spoken Parts". Not for making a part: create_part opens the app by itself.',
    inputSchema: { type: "object", properties: {} },
  },
];

export const TOOL_NAMES = TOOLS.map((t) => t.name);

/**
 * What every MCP client is told once, when it connects (the MCP server's
 * instructions): the rules that hold for every tool. What one tool needs
 * belongs in its own description, because a client may not show these to its
 * model at all.
 */
export const SERVER_INSTRUCTIONS = [
  "Spoken Parts is a voice CAD app for flat plates, L-brackets and discs. The part lives in a browser tab on this computer; these tools change it and read it.",
  "",
  "- Units: every length is millimetres. Convert inches (x 25.4) and centimetres (x 10) before calling.",
  '- Pointing: "this", "here" and "that" mean what is under the user\'s mouse; "these" and "those" mean what they selected. Pass "pointer" (the default) and never ask for coordinates.',
  "- Coordinates, only when the user gives them: x and y are millimetres from the centre of the part, x along its length, y along its width.",
  '- Pick the specific tool for the request (create_part, add_hole, round_edges, ...). For several steps in one sentence, call the tools in order, or pass the whole sentence to run_cad_command.',
  "- For a shape no other tool makes (ribs, gussets, bosses, curved or lofted parts), write replicad code with run_script. Prefer the specific tools when one fits.",
  "- To aim without the mouse, read get_part_state and pass face_id or edge_ids. Ids change after every change to the part: read again before each use.",
  "- After run_script, or any change whose shape matters, call look and check the picture before telling the user it is done.",
  "- Leave out any number the user did not give: the app has defaults. Do not invent one.",
  "- Every result already includes the part's name, size and steps. Call get_part_state only to answer about the part, to get face and edge ids, or before a script that builds on the part.",
  "- Everything can be undone with the history tool, so act on a clear request without asking for confirmation.",
  '- When a call fails, its text says why and what was done before it. Fix what it names, or rephrase, and try once more. Never repeat a call that timed out: the app may still be running it.',
  '- If a result says Spoken Parts is not open, tell the user. Only making a new part, or open_app, opens it.',
  '- Answer the user in one short sentence. The "say" field of a result is written for that.',
].join("\n");

// ------------------------------------------------------------------ argument reading

function fail(message: string): never {
  throw new Error(message);
}

function has(args: ToolArgs, key: string): boolean {
  const v = args[key];
  return v !== undefined && v !== null && !(typeof v === "string" && v.trim() === "");
}

/**
 * Read a number the way a model might send it: 20, "20", "20 mm", "2 mil",
 * "twenty", "1 inch". Lengths come back in millimetres.
 */
function readNumber(args: ToolArgs, key: string): number | undefined {
  if (!has(args, key)) return undefined;
  const raw = args[key];
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) fail(`${key} must be a real number.`);
    return raw;
  }
  if (typeof raw !== "string") fail(`${key} must be a number, got ${JSON.stringify(raw)}.`);
  const v = numberFromText(raw);
  if (v === null) fail(`${key} must be a number, got "${raw}".`);
  return v;
}

/** "20", "20 mm", "2 mil", "twenty", "minus 3", "1 inch" -> a number (lengths in millimetres), or null. */
export function numberFromText(raw: string): number | null {
  const words = wordsToDigits(raw.trim().toLowerCase().replace(/,/g, " ").replace(/-(?=[a-z])/g, " "));
  const m = /^(-|minus |negative )?\s*(\d+(?:\.\d+)?|\.\d+)\s*(mm|mils?|millimet(?:er|re)s?|cm|centimet(?:er|re)s?|in|inch|inches|"|deg|degrees?|°)?$/.exec(words);
  if (!m) return null;
  let v = Number(m[2]);
  const unit = m[3] ?? "";
  if (/^c/.test(unit)) v *= 10;
  else if (/^in|^"/.test(unit)) v *= 25.4;
  if (m[1]) v = -v;
  return Math.round(v * 1e6) / 1e6;
}

/**
 * Nudge one raw argument toward its schema type before strict validation,
 * the way a careful reader would: "20" and "20 mm" are 20, "true" is true,
 * " Top " is "top", and null or "" mean the argument was left out. Anything
 * that cannot be read is returned untouched so validation reports it.
 */
export function coerceArg(prop: JsonProp, value: unknown, tool?: string, key?: string): unknown {
  if (value === null || value === undefined) return undefined;
  if (typeof value === "string" && value.trim() === "") return undefined;
  if (Array.isArray(value)) {
    // ["stl", "dxf"] for a comma-separated string; a one-item list for a single value.
    const items = value.filter((v) => typeof v === "string" || typeof v === "number").map(String);
    if (!items.length) return undefined;
    value = prop.enum ? items[0] : items.join(", ");
  }
  if (prop.type === "number" || prop.type === "integer") {
    if (typeof value === "string") {
      // "M4" for the bare screw number.
      const text = key === "metric_size" ? value.trim().replace(/^(?:m|em)\s*/i, "") : value;
      return numberFromText(text) ?? value;
    }
    return value;
  }
  if (prop.type === "boolean") {
    if (typeof value === "string") {
      const s = value.trim().toLowerCase();
      if (s === "true" || s === "yes" || s === "on" || s === "1") return true;
      if (s === "false" || s === "no" || s === "off" || s === "0") return false;
    }
    if (typeof value === "number") return value !== 0;
    return value;
  }
  if (prop.enum) {
    // A model may answer an on/off question with true/false.
    if (typeof value === "boolean" && prop.enum.includes("on") && prop.enum.includes("off")) return value ? "on" : "off";
    if (typeof value === "number" && Number.isFinite(value)) value = String(value);
    if (typeof value === "string") return matchEnum(value, prop.enum, tool && key ? SYNONYMS[`${tool}.${key}`] : undefined) ?? value;
    return value;
  }
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  // A JSON object sent where the schema has its text (run_script params).
  if (value && typeof value === "object") return JSON.stringify(value);
  return value;
}

const flatWord = (s: string) => s.trim().toLowerCase().replace(/[\s_-]+/g, "");
const LEADING_WORDS = /^(?:the|a|an|that|those|last|latest|most recent|previous)\s+/;
const TRAILING_WORDS = /\s+(?:face|faces|side|edge|edges|view|step|feature|one|please)$/;

/**
 * An enum value from what a model might send: case, spaces and underscores
 * do not matter, the listed synonyms count, and "the top face", "that hole"
 * or "this hole" are read as "top", "hole" and "pointer". Null when nothing fits.
 */
export function matchEnum<T extends string>(raw: string, allowed: readonly T[], synonyms: Record<string, string> = {}): T | null {
  const tryOne = (text: string): T | null => {
    const flat = flatWord(text);
    for (const a of allowed) if (a === text || a.replace(/_/g, "") === flat) return a;
    for (const [word, to] of Object.entries(synonyms)) if (word === text || flatWord(word) === flat) return allowed.includes(to as T) ? (to as T) : null;
    return null;
  };
  const text = raw.trim().toLowerCase().replace(/[.!?]+$/, "");
  const direct = tryOne(text);
  if (direct) return direct;
  // "this hole", "these edges": D5, the thing under the cursor.
  if (/^(?:this|these)\b/.test(text) && allowed.includes("pointer" as T)) return "pointer" as T;
  let rest = text;
  for (let i = 0; i < 3; i++) rest = rest.replace(LEADING_WORDS, "").replace(TRAILING_WORDS, "");
  if (rest && rest !== text) {
    const stripped = tryOne(rest);
    if (stripped) return stripped;
  }
  return null;
}

/**
 * The other words a model uses for an enum value, per tool and property. Read
 * by the mappers and, before validation, by the MCP server, so a synonym is
 * never refused at the door and then accepted inside.
 */
const LINT_SYNONYMS: Record<string, string> = {
  "3d": "3d_print", "3d print": "3d_print", "3d printing": "3d_print", "3d printed": "3d_print", print: "3d_print", printing: "3d_print", printer: "3d_print", fdm: "3d_print", fff: "3d_print",
  laser: "laser_cut", "laser cut": "laser_cut", "laser cutting": "laser_cut", "laser cutter": "laser_cut", lasercut: "laser_cut", sheet: "laser_cut",
  mill: "cnc", milling: "cnc", milled: "cnc", machining: "cnc", machined: "cnc", "cnc milling": "cnc", "cnc machining": "cnc", router: "cnc",
};

export const SYNONYMS: Record<string, Record<string, string>> = {
  "create_part.shape": { stand: "phone_stand", "phone stand": "phone_stand", "tablet stand": "phone_stand", "desk stand": "phone_stand", dock: "phone_stand", "phone dock": "phone_stand", "phone holder": "phone_stand", lbracket: "l_bracket", bracket: "l_bracket", "angle bracket": "l_bracket", "l shaped bracket": "l_bracket", angle: "l_bracket", disk: "disc", circle: "disc", round: "disc", "round plate": "disc", sheet: "plate", panel: "plate", rectangle: "plate", square: "plate", "flat plate": "plate", baseplate: "plate" },
  "extrude_face.mode": { add: "extrude", pull: "extrude", raise: "extrude", boss: "extrude", up: "extrude", out: "extrude", remove: "cut", push: "cut", pocket: "cut", sink: "cut", down: "cut", in: "cut", lower: "cut", subtract: "cut" },
  "extrude_face.face": { this: "pointer", that: "pointer", here: "pointer", selected: "pointer", selection: "pointer", cursor: "pointer", hovered: "pointer", rear: "back", underside: "bottom", under: "bottom", upper: "top" },
  "add_hole.where": { here: "pointer", this: "pointer", there: "pointer", cursor: "pointer", "right here": "pointer", centre: "center", middle: "center", centered: "center", "in the center": "center", "in the centre": "center", corner: "corners", "each corner": "corners", "all corners": "corners", "four corners": "corners", "in the corners": "corners", coordinates: "xy", position: "xy" },
  "add_hole.fit": { tapped: "tap", threaded: "tap", thread: "tap", tight: "close", snug: "close", normal: "clearance", loose: "clearance", free: "clearance", through: "clearance" },
  "add_cutout.kind": { "cut out": "cutout", window: "cutout", opening: "cutout", hole: "cutout", recess: "pocket", notch: "pocket", rectangle: "pocket", rectangular: "pocket", "rounded slot": "slot", oblong: "slot" },
  "add_cutout.where": { here: "pointer", this: "pointer", there: "pointer", cursor: "pointer", centre: "center", middle: "center", centered: "center", coordinates: "xy", position: "xy" },
  "pattern_feature.mirror": { "left right": "x", "left to right": "x", sideways: "x", across: "x", "front back": "y", "front to back": "y", "x axis": "x", "y axis": "y" },
  "pattern_feature.feature": { script: "object", objects: "object", body: "object", boss: "object", bosses: "object", rib: "object", gusset: "object", that: "last", it: "last", previous: "last", this: "pointer", these: "pointer", here: "pointer", selected: "pointer", holes: "hole", slots: "slot", pockets: "pocket", cutout: "pocket", window: "pocket" },
  "round_edges.kind": { round: "fillet", rounded: "fillet", radius: "fillet", filet: "fillet", "fill it": "fillet", bevel: "chamfer", break: "chamfer", chamber: "chamfer" },
  "round_edges.edges": { these: "pointer", this: "pointer", selected: "pointer", selection: "pointer", here: "pointer", corners: "vertical", corner: "vertical", "the corners": "vertical", "vertical edges": "vertical", sides: "vertical", everything: "all", every: "all", "all edges": "all", hole: "holes", "hole edges": "holes", "top edges": "top", "bottom edges": "bottom", outer: "outline", "outer edges": "outline", "outside edges": "outline", outside: "outline", perimeter: "outline", "outer corners": "vertical" },
  "add_kit_holes.what": { kit: "grid", "hole grid": "grid", "kit holes": "grid", "kit grid": "grid", pattern: "grid", "hole pattern": "grid", "nema 17": "nema17", "nema-17": "nema17", "nema 23": "nema23", stepper: "nema17", motor: "nema17", "motor mount": "nema17" },
  "add_kit_holes.where": { here: "pointer", this: "pointer", there: "pointer", cursor: "pointer", centre: "center", middle: "center", centered: "center", coordinates: "xy", position: "xy" },
  "add_kit_holes.face": { this: "pointer", that: "pointer", here: "pointer", selected: "pointer", cursor: "pointer", rear: "back", underside: "bottom", upper: "top" },
  "edit_feature.action": { edit: "change", set: "change", update: "change", modify: "change", adjust: "change", make: "change", remove: "delete", erase: "delete", "get rid of": "delete", "get rid": "delete", lose: "delete", drop: "delete", shift: "move", nudge: "move", scale: "resize", size: "resize", grow: "resize", shrink: "resize" },
  "edit_feature.feature": { object: "script", objects: "script", body: "script", that: "last", it: "last", previous: "last", this: "pointer", these: "pointer", here: "pointer", selected: "pointer", selection: "pointer", cursor: "pointer", holes: "hole", slots: "slot", pockets: "pocket", cutout: "pocket", fillets: "fillet", round: "fillet", chamfers: "chamfer", bevel: "chamfer", patterns: "pattern", array: "pattern", cut: "extrude", extrusion: "extrude", "kit grid": "grid", "kit holes": "grid" },
  "edit_feature.parameter": { dia: "diameter", rad: "radius", number: "count", copies: "count", offset: "inset", deep: "depth", deeper: "depth", shallower: "depth", long: "length", wide: "width", tall: "height", gap: "spacing", pitch: "spacing", bigger: "size", larger: "size", smaller: "size" },
  "edit_feature.dimension": { long: "length", longer: "length", shorter: "length", x: "length", wide: "width", wider: "width", narrower: "width", y: "width", depth: "width", thick: "thickness", thicker: "thickness", thinner: "thickness", z: "thickness", tall: "height", taller: "height", higher: "height", shorter_height: "height" },
  "edit_feature.direction": { west: "left", east: "right", north: "up", forward: "up", south: "down", back: "down", backward: "down", backwards: "down", higher: "raise", lift: "raise", upward: "raise", lower_down: "lower", sink: "lower", downward: "lower" },
  "history.action": { back: "undo", "undo last": "undo", "step back": "undo", goto: "go_to_step", "go to": "go_to_step", "go to step": "go_to_step", rollback: "go_to_step", before: "go_before", "go back before": "go_before", reset: "start_over", clear: "start_over", restart: "start_over", "start again": "start_over", new: "start_over" },
  "history.kind": { holes: "hole", round: "fillet", fillets: "fillet", bevel: "chamfer", chamfers: "chamfer", cut: "extrude", cutout: "pocket", array: "pattern", "kit grid": "grid" },
  "set_view.view": { isometric: "iso", home: "iso", "3d": "iso", default: "iso", perspective: "iso", plan: "top", above: "top", underside: "bottom", below: "bottom", rear: "back", side: "right", "flip over": "flip", "other side": "flip", "zoom to fit": "fit", all: "fit", reset: "fit", whole: "fit" },
  "set_view.display": { solid: "shaded", normal: "shaded", shade: "shaded", wire: "wireframe", "wire frame": "wireframe", transparent: "xray", "x ray": "xray", "see through": "xray", ghost: "xray", dims: "dimensions", measurements: "dimensions", sizes: "dimensions" },
  "set_view.section": { true: "on", false: "off", show: "on", hide: "off", yes: "on", no: "off", open: "on", close: "off" },
  "set_view.zoom": { closer: "in", nearer: "in", further: "out", away: "out" },
  "set_view.rotate": { anticlockwise: "left", counterclockwise: "left", clockwise: "right", ccw: "left", cw: "right", "tilt up": "up", "tilt down": "down", above: "down", below: "up" },
  "run_script.mode": { fuse: "add", join: "add", union: "add", boss: "add", object: "add", body: "add", subtract: "cut", remove: "cut", engrave: "cut", pocket: "cut", whole: "replace", "whole part": "replace", part: "replace", new: "replace" },
  "rotate_part.axis": { "x axis": "x", "y axis": "y", "z axis": "z", vertical: "z", flat: "z", length: "x", lengthwise: "x", width: "y", widthwise: "y" },
  "rotate_part.direction": { ccw: "counterclockwise", anticlockwise: "counterclockwise", "anti clockwise": "counterclockwise", "counter clockwise": "counterclockwise", cw: "clockwise" },
  "rotate_part.feature": { script: "object", body: "object", boss: "object", rib: "object", gusset: "object", whole: "part", "whole part": "part", it: "part", model: "part", plate: "part", bracket: "part", disc: "part", everything: "part", this: "pointer", that: "last", here: "pointer", selected: "pointer", cutout: "pocket", window: "pocket", slots: "slot", pockets: "pocket" },
  "set_view.spin": { true: "on", false: "off", start: "on", stop: "off", yes: "on", no: "off" },
  "lint_for_process.process": LINT_SYNONYMS,
  "auto_fix_for_process.process": LINT_SYNONYMS,
  "fix_design_issue.issue": { clearance: "hole_fit", "bolt clearance": "hole_fit", kerf: "hole_fit", "tight hole": "hole_fit", "tight holes": "hole_fit", everything: "all", every: "all", "all of them": "all", first: "worst", next: "worst", it: "worst", that: "worst", this: "worst", tipping: "tip_over", tip: "tip_over", "tips over": "tip_over", stability: "tip_over", wobble: "flex", wobbly: "flex", "thin wall": "thin_wall", wall: "thin_wall", "hole edge": "hole_edge", "edge distance": "hole_edge", "hole clearance": "hole_edge", "small hole": "small_hole", "sharp corner": "sharp_corner", "sharp corners": "sharp_corner", corners: "sharp_corner", slot: "narrow_slot", "narrow slot": "narrow_slot" },
  "inspect_part.question": { weight: "mass", weigh: "mass", heavy: "mass", grams: "mass", dimensions: "size", dimension: "size", "bounding box": "size", big: "size", bed: "fit", fits: "fit", "printer bed": "fit", thinnest: "wall", "wall thickness": "wall", "min wall": "wall", "smallest wall": "wall", "thinnest wall": "wall", "hole count": "holes", "how many holes": "holes", describe: "summary", info: "summary", all: "summary", everything: "summary", overview: "summary" },
};

function synonymsFor(tool: string, key: string): Record<string, string> {
  return SYNONYMS[`${tool}.${key}`] ?? {};
}

function needNumber(args: ToolArgs, key: string, why: string): number {
  const v = readNumber(args, key);
  if (v === undefined) fail(why);
  return v;
}

function positive(args: ToolArgs, key: string): number | undefined {
  const v = readNumber(args, key);
  if (v !== undefined && !(v > 0)) fail(`${key} must be greater than zero, got ${v}.`);
  return v;
}

function readInt(args: ToolArgs, key: string, min: number, max: number): number | undefined {
  const v = readNumber(args, key);
  if (v === undefined) return undefined;
  if (!Number.isInteger(v) || v < min || v > max) fail(`${key} must be a whole number from ${min} to ${max}, got ${v}.`);
  return v;
}

function readBool(args: ToolArgs, key: string): boolean | undefined {
  if (!has(args, key)) return undefined;
  const raw = args[key];
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "number") return raw !== 0;
  const s = String(raw).trim().toLowerCase();
  if (["true", "yes", "on", "1", "show"].includes(s)) return true;
  if (["false", "no", "off", "0", "hide"].includes(s)) return false;
  fail(`${key} must be true or false, got "${String(raw)}".`);
}

/** Read an enum value, forgiving case, punctuation and the listed synonyms. */
function readEnum<T extends string>(args: ToolArgs, key: string, allowed: readonly T[], synonyms: Record<string, string> = {}): T | undefined {
  if (!has(args, key)) return undefined;
  const raw = args[key];
  const text = Array.isArray(raw) ? String(raw[0] ?? "") : typeof raw === "boolean" && allowed.includes("on" as T) ? (raw ? "on" : "off") : String(raw);
  const found = matchEnum(text, allowed, synonyms);
  if (found) return found;
  fail(`${key} must be one of ${allowed.join(", ")}; got "${String(raw)}".`);
}

function needEnum<T extends string>(args: ToolArgs, key: string, allowed: readonly T[], synonyms: Record<string, string> = {}): T {
  const v = readEnum(args, key, allowed, synonyms);
  if (v === undefined) fail(`${key} is required: one of ${allowed.join(", ")}.`);
  return v;
}

/** The linter's process from a tool's `process` argument, however the model wrote it, as the app's own key. */
function needLintProcess(args: ToolArgs, tool: string): Process {
  const named = readEnum(args, "process", LINT_NAMES, synonymsFor(tool, "process")) ?? lintProcessOf(typeof args.process === "string" ? args.process : "");
  if (!named) fail(`process is required: one of ${LINT_NAMES.join(", ")}.`);
  return toProcess(named);
}

/** "M4", "m4", "M 4", "4", 4, "M4 screw" -> "M4". Throws for sizes the app has no data for. */
export function screwSpec(raw: unknown): string {
  const text = typeof raw === "number" ? String(raw) : typeof raw === "string" ? wordsToDigits(raw.trim().toLowerCase()) : "";
  const m = /^(?:m|em)?\s*(\d+(?:\.\d+)?)(?:\s*(?:mm|screws?|bolts?|clearance|hole))?$/.exec(text);
  const key = m ? `M${Number(m[1])}` : "";
  if (!METRIC[key]) fail(`Unknown screw size "${String(raw)}". Use one of ${SCREW_SIZES.join(", ")}.`);
  return key;
}

function readSpec(args: ToolArgs, ...keys: string[]): string | undefined {
  for (const k of keys) if (has(args, k)) return screwSpec(args[k]);
  return undefined;
}

/** Drop undefined keys so commands serialise cleanly and compare cleanly. */
function compact<T extends object>(o: T): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) if (v !== undefined) out[k] = v;
  return out as T;
}

function readWhere(args: ToolArgs, allowed: readonly ("pointer" | "center" | "corners" | "xy")[], tool: string): Where {
  let at = readEnum(args, "where", allowed, synonymsFor(tool, "where"));
  const x = readNumber(args, "x");
  const y = readNumber(args, "y");
  // A model that gives coordinates or an inset but forgets `where` still means it.
  if (at === undefined && x !== undefined && y !== undefined && allowed.includes("xy")) at = "xy";
  if (at === undefined && has(args, "inset") && allowed.includes("corners")) at = "corners";
  if (at === "xy") {
    if (x === undefined || y === undefined) fail('where "xy" needs both x and y, in millimetres from the centre of the part.');
    return { at: "xy", x, y };
  }
  if (at === "corners") return compact({ at: "corners" as const, inset: positive(args, "inset") });
  if (at === "center") return { at: "center" };
  return { at: "pointer" };
}

function readTarget(args: ToolArgs, fallback: FeatureTarget | undefined): FeatureTarget | undefined {
  const step = readInt(args, "step", 1, 500);
  if (step !== undefined) return { by: "step", step };
  const feature = readEnum(args, "feature", [...EDIT_FEATURES, "cpattern"] as const, { ...synonymsFor("edit_feature", "feature"), "circular pattern": "cpattern" });
  if (feature === undefined || feature === "last") return fallback;
  if (feature === "pointer") {
    // "this hole": the pointed step, and the app falls back to the newest hole when nothing is pointed at.
    const named = String(args.feature).trim().toLowerCase().replace(/^(?:this|these)\s+/, "");
    const kind = named && named !== String(args.feature).trim().toLowerCase() ? matchEnum(named, STEP_KINDS, synonymsFor("edit_feature", "feature")) : null;
    return kind ? { by: "pointer", kind } : POINTED;
  }
  const all = readBool(args, "all");
  return compact({ by: "kind" as const, kind: feature as FeatureKind, all: all ? true : undefined });
}

/** "stl, dxf" / "STL and STEP" / "all" -> ["stl", "dxf"]. */
export function parseFormats(raw: unknown): ExportFormat[] {
  const text = (Array.isArray(raw) ? raw.join(",") : typeof raw === "string" ? raw : "").toLowerCase();
  if (!text.trim()) return ["stl"];
  if (/\b(?:all|everything|every|both cad)\b/.test(text)) return [...FORMATS];
  const out: ExportFormat[] = [];
  for (const word of text.split(/[\s,;/+&]+|\band\b/).map((w) => w.replace(/^\./, "").trim()).filter(Boolean)) {
    const f: ExportFormat | null = word === "stl" ? "stl" : word === "step" || word === "stp" ? "step" : word === "dxf" ? "dxf" : null;
    if (f === null) {
      if (["file", "files", "format", "formats", "a", "an", "the", "as", "and", "or"].includes(word)) continue;
      fail(`Unknown export format "${word}". Use any of ${FORMATS.join(", ")}.`);
    }
    if (!out.includes(f)) out.push(f);
  }
  if (!out.length) fail(`No export format given. Use any of ${FORMATS.join(", ")}.`);
  return out;
}

const GROWS = /^(?:longer|wider|thicker|taller|higher|deeper|bigger|larger)$/;
const SHRINKS = /^(?:shorter|narrower|thinner|lower|shallower|smaller)$/;

/**
 * "Make it thicker" with no number: +1 grows, -1 shrinks. From `bigger`, or
 * from a comparative a model put in `dimension` or `parameter` ("thicker").
 * Undefined when neither says which way.
 */
function growDirection(a: ToolArgs): 1 | -1 | undefined {
  const bigger = readBool(a, "bigger");
  if (bigger !== undefined) return bigger ? 1 : -1;
  for (const key of ["dimension", "parameter"]) {
    if (!has(a, key)) continue;
    const word = String(a[key]).trim().toLowerCase().replace(/^(?:a bit |a little |slightly )/, "");
    if (GROWS.test(word)) return 1;
    if (SHRINKS.test(word)) return -1;
  }
  return undefined;
}

// ------------------------------------------------------------------ tool -> commands

/** face_id and edge_ids, from a scene summary: what stands in for the mouse. */
function readAim(args: ToolArgs): OnIds | undefined {
  const face = readInt(args, "face_id", 0, 100000);
  let edges: number[] | undefined;
  if (has(args, "edge_ids")) {
    const raw = args.edge_ids;
    const parts = Array.isArray(raw) ? raw : String(raw).split(/[\s,;]+/).filter(Boolean);
    edges = parts.map((p) => {
      const n = typeof p === "number" ? p : Number(String(p).replace(/^#/, ""));
      if (!Number.isInteger(n) || n < 0) fail(`edge_ids must be whole numbers from get_part_state, got "${String(p)}".`);
      return n;
    });
    if (!edges.length) edges = undefined;
  }
  if (face === undefined && !edges) return undefined;
  return compact({ face, edges });
}

/** A script's params: a JSON object of numbers, sent as an object or as its text. */
function readParams(raw: unknown): Record<string, number> | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  let obj: unknown = raw;
  if (typeof raw === "string") {
    try {
      obj = JSON.parse(raw);
    } catch {
      fail('params must be a JSON object of numbers, e.g. {"len": 30, "height": 12}.');
    }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) fail('params must be a JSON object of numbers, e.g. {"len": 30, "height": 12}.');
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const n = typeof v === "number" ? v : typeof v === "string" ? numberFromText(v) : null;
    if (n === null || !Number.isFinite(n)) fail(`params.${k} must be a number, got ${JSON.stringify(v)}.`);
    out[k] = n;
  }
  return Object.keys(out).length ? out : undefined;
}

type Mapper = (args: ToolArgs) => ToolPlan;
const commands = (...list: Command[]): ToolPlan => ({ kind: "commands", commands: list });

const MAPPERS: Record<string, Mapper> = {
  create_part(a) {
    const shape = needEnum(a, "shape", SHAPES, synonymsFor("create_part", "shape"));
    const count = readInt(a, "hole_count", 1, 64);
    const spec = readSpec(a, "screw_size");
    const dia = positive(a, "hole_diameter");
    const holes = count !== undefined || spec !== undefined || dia !== undefined ? compact({ count, spec, dia: spec ? undefined : dia }) : undefined;
    // A plate or disc has no height of its own: a model that says "height 3" means the thickness.
    if (shape === "phone_stand") {
      // Length is how deep the base is on the desk; height is the length of the back rest.
      return commands(compact({ type: "create" as const, shape: "stand" as const, length: positive(a, "length"), width: positive(a, "width"), height: positive(a, "height"), thickness: positive(a, "thickness"), angle: positive(a, "angle") }));
    }
    const thickness = positive(a, "thickness") ?? (shape === "l_bracket" ? undefined : positive(a, "height"));
    if (shape === "disc") return commands(compact({ type: "create" as const, shape: "disc" as const, diameter: positive(a, "diameter") ?? positive(a, "length"), thickness, holes }));
    if (shape === "l_bracket") {
      return commands(compact({ type: "create" as const, shape: "lbracket" as const, length: positive(a, "length"), height: positive(a, "height"), width: positive(a, "width"), thickness, holes }));
    }
    return commands(compact({ type: "create" as const, shape: "plate" as const, length: positive(a, "length"), width: positive(a, "width"), thickness, holes }));
  },

  extrude_face(a) {
    const distance = needNumber(a, "distance", "distance is required: how many millimetres to extrude or cut.");
    if (distance === 0) fail("distance must not be zero.");
    const mode = readEnum(a, "mode", ["extrude", "cut"] as const, synonymsFor("extrude_face", "mode"));
    const dist = mode === "cut" ? -Math.abs(distance) : mode === "extrude" ? Math.abs(distance) : distance;
    const aim = readAim(a);
    if (aim) return commands({ type: "extrude", dist, face: "pointer", aim });
    return commands(compact({ type: "extrude" as const, dist, face: readEnum(a, "face", FACES, synonymsFor("extrude_face", "face")) ?? "pointer", these: readBool(a, "these") }));
  },

  add_hole(a) {
    const spec = readSpec(a, "screw_size", "metric_size");
    const dia = positive(a, "diameter");
    let fit = readEnum<HoleFit>(a, "fit", FITS, synonymsFor("add_hole", "fit"));
    // "clearance" is what a hole with a screw size gets anyway; saying it changes nothing, so it is not sent.
    if (fit === "clearance") fit = undefined;
    const cbore = readBool(a, "counterbore") ? true : undefined;
    if ((fit === "tap" || fit === "close" || cbore) && !spec) fail("A tapped, close-fit or counterbored hole needs a screw size such as M4.");
    const aim = readAim(a);
    // A face named by id: the hole goes at that face's centre, unless coordinates say where.
    const where = aim && !has(a, "x") ? ({ at: "pointer" } as Where) : readWhere(a, ["pointer", "center", "corners", "xy"], "add_hole");
    return commands(compact({ type: "hole" as const, spec, dia: spec ? undefined : dia, fit, cbore, depth: positive(a, "depth"), where, aim }));
  },

  add_cutout(a) {
    const named = needEnum(a, "kind", ["slot", "pocket", "cutout"] as const, synonymsFor("add_cutout", "kind"));
    const kind = named === "slot" ? "slot" : "pocket";
    const through = readBool(a, "through") ?? named === "cutout";
    const depth = positive(a, "depth");
    const aim = readAim(a);
    const where = aim ? ({ at: "pointer" } as Where) : readWhere(a, ["pointer", "center", "xy"], "add_cutout");
    const length = positive(a, "length");
    const width = positive(a, "width");
    if (kind === "pocket" && depth !== undefined && length === undefined && width === undefined) {
      fail('A pocket needs a length and a width. To cut a whole face down ("cut this 2 deep"), use extrude_face with mode "cut".');
    }
    if (kind === "slot") {
      // A slot with no depth already goes through, so `through` only has to clear a depth.
      return commands(compact({ type: "slot" as const, len: length, wid: width, ang: readNumber(a, "angle"), depth: through ? undefined : depth, where, aim }));
    }
    // For a pocket the session reads depth 0 as "all the way through".
    return commands(compact({ type: "pocket" as const, w: length, h: width, depth: through ? 0 : depth, r: positive(a, "corner_radius"), where, aim }));
  },

  pattern_feature(a) {
    const step = readInt(a, "step", 1, 500);
    const feature = readEnum(a, "feature", ["last", "pointer", "object", "hole", "slot", "pocket"] as const, synonymsFor("pattern_feature", "feature"));
    const target: FeatureTarget | undefined =
      step !== undefined ? { by: "step", step } : feature === "pointer" ? POINTED : feature === "object" ? { by: "kind", kind: "script" } : feature && feature !== "last" ? { by: "kind", kind: feature } : undefined;
    const mirror = readEnum(a, "mirror", ["x", "y"] as const, synonymsFor("pattern_feature", "mirror"));
    if (mirror) return commands(compact({ type: "mirror" as const, axis: mirror, target }));
    const around = readInt(a, "circular_count", 2, 100);
    if (around !== undefined) return commands(compact({ type: "cpattern" as const, n: around, target }));
    const nx = readInt(a, "count_x", 1, 100) ?? 1;
    const ny = readInt(a, "count_y", 1, 100) ?? 1;
    if (nx * ny < 2) fail("A pattern needs at least two copies: give count_x, count_y or circular_count, or mirror.");
    const sx = positive(a, "spacing_x");
    const sy = positive(a, "spacing_y");
    return commands(compact({ type: "pattern" as const, nx, ny, dx: sx ?? sy, dy: sy ?? sx, target }));
  },

  round_edges(a) {
    const kind = needEnum(a, "kind", ["fillet", "chamfer"] as const, synonymsFor("round_edges", "kind"));
    const size = needNumber(a, "size", `size is required: the ${kind === "fillet" ? "fillet radius" : "chamfer distance"} in millimetres.`);
    if (!(size > 0)) fail(`size must be greater than zero, got ${size}.`);
    const aim = readAim(a);
    // Edges named by id are the selection: "these".
    const edges: EdgeTarget = aim?.edges ? "pointer" : (readEnum<EdgeTarget>(a, "edges", EDGES, synonymsFor("round_edges", "edges")) ?? "pointer");
    const these = aim?.edges ? true : readBool(a, "these");
    return commands(kind === "fillet" ? compact({ type: "fillet" as const, r: size, edges, these, aim }) : compact({ type: "chamfer" as const, d: size, edges, these, aim }));
  },

  add_kit_holes(a) {
    const what = needEnum(a, "what", ["grid", "nema17", "nema23"] as const, synonymsFor("add_kit_holes", "what"));
    if (what === "grid") {
      let kit: string | undefined;
      if (has(a, "kit")) {
        kit = findKit(String(a.kit))?.key;
        if (!kit) fail(`Unknown kit "${String(a.kit)}". Use one of ${KIT_KEYS.join(", ")}.`);
      }
      const aim = readAim(a);
      return commands(compact({ type: "kit" as const, what, kit, where: { at: "pointer" } as Where, face: aim ? "pointer" : (readEnum(a, "face", FACES, synonymsFor("add_kit_holes", "face")) ?? "pointer"), aim }));
    }
    const aim = readAim(a);
    return commands(compact({ type: "kit" as const, what, where: aim && !has(a, "x") ? ({ at: "pointer" } as Where) : readWhere(a, ["pointer", "center", "xy"], "add_kit_holes"), aim }));
  },

  edit_feature(a) {
    const named = has(a, "step") || has(a, "feature");
    const paramAsDim = has(a, "parameter") ? matchEnum(String(a.parameter), DIMENSIONS, synonymsFor("edit_feature", "dimension")) : null;
    let dim = readEnum<BaseDim>(a, "dimension", DIMENSIONS, synonymsFor("edit_feature", "dimension"));
    let action = readEnum(a, "action", ["change", "resize", "delete", "move"] as const, synonymsFor("edit_feature", "action"));
    if (action === undefined) {
      if (dim !== undefined && !named) action = "resize";
      else if (has(a, "direction")) action = "move";
      else if (has(a, "value") || has(a, "delta") || has(a, "screw_size") || has(a, "bigger")) action = "change";
      else fail("action is required: one of change, resize, delete, move.");
    }
    // "Make it thicker" with no number: which way, from `bigger` or from the comparative word itself.
    const dir = growDirection(a);

    // The base size and a step's number are told apart by what was named, never by guessing:
    // with no step named, "change the thickness to 5" is the part's thickness whatever verb was used.
    if (action === "change" && !named && !has(a, "screw_size")) {
      if (dim === undefined && paramAsDim && paramAsDim !== "diameter") dim = paramAsDim;
      if (dim === "diameter") fail('Say which diameter: the whole disc (action "resize", dimension "diameter") or a hole (feature "hole" or "pointer").');
      if (dim !== undefined) action = "resize";
    }
    if (action === "resize") {
      if (dim === undefined && paramAsDim) dim = paramAsDim;
      if (dim === undefined) fail('resize needs "dimension": the length, width, thickness, height or diameter of the whole part.');
      const delta = readNumber(a, "delta");
      const value = positive(a, "value");
      if (delta === undefined && value === undefined) {
        if (dir !== undefined) return commands({ type: "resize", dim, dir });
        fail('resize needs "value" (the new size) or "delta" (how much to add), in millimetres, or "bigger" (true or false) when no number was said.');
      }
      if (delta === 0) fail("delta must not be zero.");
      return commands(delta !== undefined ? { type: "resize", dim, delta } : { type: "resize", dim, value });
    }
    const target = readTarget(a, { by: "last" }) ?? { by: "last" };
    if (action === "delete") return commands({ type: "delete", target });
    if (action === "move") {
      const dir = needEnum(a, "direction", ["left", "right", "up", "down", "raise", "lower"] as const, synonymsFor("edit_feature", "direction"));
      const dist = needNumber(a, "distance", "move needs a distance in millimetres.");
      if (dist === 0) fail("distance must not be zero.");
      return commands({ type: "move", target, dir, dist: Math.abs(dist) });
    }
    // A step named together with a dimension word ("the slot, length 30") means that step's number of the same name.
    let param: string | undefined = readEnum(a, "parameter", [...EDIT_PARAMS, "pitch"] as const, synonymsFor("edit_feature", "parameter"));
    if (param === undefined && dim !== undefined) param = dim;
    // A step's own "thickness" is how deep it goes.
    if (param === "thickness") param = "depth";
    const spec = readSpec(a, "screw_size");
    const delta = readNumber(a, "delta");
    const value = readNumber(a, "value");
    if (spec === undefined && delta === undefined && value === undefined) {
      if (dir !== undefined) return commands(compact({ type: "edit" as const, target, param, dir }));
      fail('change needs "value" (the new number), "delta" (how much to add) or "screw_size", or "bigger" (true or false) when no number was said.');
    }
    if (delta === 0) fail("delta must not be zero.");
    const scriptParam = has(a, "script_param") ? String(a.script_param).trim() : undefined;
    if (spec !== undefined) return commands(compact({ type: "edit" as const, target, param, spec }));
    if (delta !== undefined) return commands(compact({ type: "edit" as const, target, param, delta, scriptParam }));
    return commands(compact({ type: "edit" as const, target, param, value, scriptParam }));
  },

  rotate_part(a) {
    let deg = needNumber(a, "degrees", "degrees is required: how far to turn, for example 90.");
    if (deg === 0) fail("degrees must not be zero.");
    if (Math.abs(deg) > 3600) fail(`degrees must be under 3600, got ${deg}.`);
    const direction = readEnum(a, "direction", ["counterclockwise", "clockwise"] as const, synonymsFor("rotate_part", "direction"));
    if (direction === "clockwise") deg = -Math.abs(deg);
    else if (direction === "counterclockwise") deg = Math.abs(deg);
    const step = readInt(a, "step", 1, 500);
    const feature = readEnum(a, "feature", ROTATE_TARGETS, synonymsFor("rotate_part", "feature"));
    let target: FeatureTarget | undefined;
    if (step !== undefined) target = { by: "step", step };
    else if (feature === "pointer") target = POINTED;
    else if (feature === "slot" || feature === "pocket") target = { by: "kind", kind: feature };
    else if (feature === "object") target = { by: "kind", kind: "script" };
    else if (feature === "last") target = { by: "last" };
    const axis = readEnum<Axis>(a, "axis", AXES, synonymsFor("rotate_part", "axis"));
    if (target) return commands(compact({ type: "rotate" as const, deg, target, axis }));
    return commands(compact({ type: "rotate" as const, deg, axis }));
  },

  history(a) {
    const action = needEnum(a, "action", ["undo", "redo", "go_to_step", "go_before", "start_over"] as const, synonymsFor("history", "action"));
    if (action === "undo" || action === "redo") return commands({ type: action, n: readInt(a, "count", 1, 100) ?? 1 });
    if (action === "start_over") return commands({ type: "reset" });
    const step = readInt(a, "step", 0, 500);
    if (action === "go_to_step") {
      if (step === undefined) fail("go_to_step needs the step number to roll back to.");
      return commands({ type: "goto", step });
    }
    const kind = readEnum<FeatureKind>(a, "kind", STEP_KINDS, synonymsFor("history", "kind"));
    if (kind !== undefined) return commands({ type: "goto", before: kind });
    if (step === undefined) fail('go_before needs "kind" (for example fillet) or a step number.');
    return commands({ type: "goto", step: Math.max(0, step - 1) });
  },

  set_view(a) {
    const out: Command[] = [];
    const view = readEnum<ViewName>(a, "view", VIEWS, synonymsFor("set_view", "view"));
    if (view) out.push({ type: "view", view });
    const orbit = readEnum<OrbitDir>(a, "rotate", ORBIT_DIRS, synonymsFor("set_view", "rotate"));
    const deg = readNumber(a, "degrees");
    if (deg !== undefined && !orbit) fail('degrees needs rotate: which way to turn the view, "left", "right", "up" or "down". To turn the part itself, use rotate_part.');
    if (orbit) {
      if (deg !== undefined && !(Math.abs(deg) > 0 && Math.abs(deg) <= 360)) fail(`degrees must be from 1 to 360, got ${deg}.`);
      // A negative angle is the other way round.
      const back: Record<OrbitDir, OrbitDir> = { left: "right", right: "left", up: "down", down: "up" };
      out.push(compact({ type: "orbit" as const, dir: deg !== undefined && deg < 0 ? back[orbit] : orbit, deg: deg === undefined ? undefined : Math.abs(deg) }));
    }
    const display = readEnum(a, "display", DISPLAYS, synonymsFor("set_view", "display"));
    if (display) out.push({ type: "display", mode: display, on: readBool(a, "show") ?? true });
    const axis = readEnum(a, "section_axis", ["x", "y", "z"] as const);
    const section = readEnum(a, "section", ["on", "off"] as const, synonymsFor("set_view", "section")) ?? (axis ? "on" : undefined);
    if (section === "on") out.push({ type: "section", on: true, axis: axis ?? "x" });
    else if (section === "off") out.push({ type: "section", on: false });
    const zoom = readEnum(a, "zoom", ["in", "out"] as const, synonymsFor("set_view", "zoom"));
    if (zoom) out.push({ type: "zoom", dir: zoom });
    const spin = readEnum(a, "spin", ["on", "off"] as const, synonymsFor("set_view", "spin"));
    if (spin) out.push({ type: "spin", on: spin === "on" });
    if (!out.length) fail("Nothing to change: give one of view, rotate, display, section, zoom or spin.");
    return commands(...out);
  },

  inspect_part(a) {
    const q = needEnum<InspectQuestion>(a, "question", QUESTIONS, synonymsFor("inspect_part", "question"));
    let material: string | undefined;
    if (has(a, "material")) {
      material = findMaterial(String(a.material))?.key;
      if (!material) fail(`Unknown material "${String(a.material)}". Try one of ${MATERIAL_KEYS.join(", ")}.`);
    }
    const bx = positive(a, "bed_x");
    const by = positive(a, "bed_y");
    const bz = positive(a, "bed_z");
    let bed: number[] | undefined;
    if (bx !== undefined || by !== undefined) {
      // People say "a 220 bed" for a square one.
      bed = [bx ?? (by as number), by ?? (bx as number)];
      if (bz !== undefined) bed.push(bz);
    }
    return commands(compact({ type: "inspect" as const, q, material, bed }));
  },

  export_part(a) {
    const formats = parseFormats(a.formats);
    const send = has(a, "destination") ? String(a.destination).trim() : undefined;
    return commands(compact({ type: "export" as const, formats, send }));
  },

  check_design(a) {
    const named = has(a, "process") ? String(a.process) : undefined;
    const process = named === undefined ? undefined : (findProcess(named.replace(/_/g, " ")) ?? fail(`Unknown process "${named}". Use one of ${PROCESS_NAMES.join(", ")}.`));
    return commands(compact({ type: "check" as const, process }));
  },

  lint_for_process(a) {
    return commands({ type: "process", process: needLintProcess(a, "lint_for_process") });
  },

  auto_fix_for_process(a) {
    return commands(has(a, "process") ? { type: "fix", all: true, process: needLintProcess(a, "auto_fix_for_process") } : { type: "fix", all: true });
  },

  fix_design_issue(a) {
    const issue = readEnum(a, "issue", ISSUES, synonymsFor("fix_design_issue", "issue")) ?? "worst";
    if (issue === "all") return commands({ type: "fix", all: true });
    return commands(issue === "worst" ? { type: "fix" } : { type: "fix", rule: issue as IssueRule });
  },

  set_parameter(a) {
    const name = typeof a.name === "string" ? a.name.trim() : "";
    if (!name) fail('name is required: the parameter to set, e.g. "angle" or "hole1_diameter".');
    if (name.length > 60) fail("name is too long for a parameter name.");
    const value = readNumber(a, "value");
    const delta = readNumber(a, "delta");
    if (value === undefined && delta === undefined) fail('set_parameter needs "value" (the new number) or "delta" (how much to add).');
    if (delta === 0) fail("delta must not be zero.");
    return commands(value !== undefined ? { type: "param", name, value } : { type: "param", name, delta });
  },

  list_parameters() {
    return commands({ type: "inspect", q: "parameters" });
  },

  look_at_part(a) {
    return commands(compact({ type: "snapshot" as const, view: readEnum<ViewName>(a, "view", LOOK_VIEWS, synonymsFor("set_view", "view")) }));
  },

  get_part_state() {
    return commands({ type: "scene" });
  },

  look(a) {
    return commands(compact({ type: "look" as const, view: readEnum(a, "view", ["top", "bottom", "front", "back", "left", "right", "iso"] as const, synonymsFor("set_view", "view")) }));
  },

  run_script(a) {
    const code = typeof a.code === "string" ? a.code.trim() : "";
    if (!code) fail("code is required: the body of a function that returns a solid, using replicad.");
    if (code.length > 20000) fail("code is too long: keep a script under 20000 characters.");
    const params = readParams(a.params);
    const aim = readAim(a);
    const where = aim && !has(a, "x") ? ({ at: "pointer" } as Where) : has(a, "where") || has(a, "x") ? readWhere(a, ["pointer", "center", "xy"], "run_script") : undefined;
    const name = typeof a.name === "string" && a.name.trim() ? a.name.trim().slice(0, 40) : undefined;
    const step = readInt(a, "step", 1, 500);
    // A new step is an object unless told otherwise; a changed one keeps its own mode unless told.
    const mode = readEnum(a, "mode", ["add", "cut", "replace"] as const, synonymsFor("run_script", "mode")) ?? (step === undefined ? "add" : undefined);
    return commands(compact({ type: "script" as const, code, name, params, where, aim, mode, step }));
  },

  open_app() {
    return { kind: "open" };
  },

  run_cad_command(a) {
    const text = typeof a.command === "string" ? a.command.trim() : "";
    if (!text) fail('command is required: the CAD request in plain words, e.g. "set the material to steel".');
    if (text.length > 600) fail("command is too long. Send one or two sentences at a time.");
    return { kind: "text", text };
  },
};

/**
 * Turn a tool call into what the hub should run. Throws an Error with a
 * sentence the agent can act on when the arguments make no sense.
 */
export function planTool(name: string, args: unknown): ToolPlan {
  const mapper = MAPPERS[name];
  if (!mapper) fail(`Unknown Spoken Parts tool "${name}".`);
  if (args !== undefined && args !== null && (typeof args !== "object" || Array.isArray(args))) fail(`Arguments for ${name} must be an object.`);
  return mapper((args ?? {}) as ToolArgs);
}

// ------------------------------------------------------------------ what a request means

/**
 * Commands that only make sense said to the app in front of you: history,
 * view and read-only questions. "Undo", "top", "fit", "never mind", "delete
 * that" and "how big is it" are just as likely to be meant for something
 * else, so the hooks take them only when the Spoken Parts tab has focus.
 */
// "One more", "same again" and "next one" are as generic as "undo": they need the tab focused too.
// "Check it" and "fix it" are said of anything; they too need the tab focused.
const GENERIC_TYPES = new Set<Command["type"]>(["undo", "redo", "reset", "goto", "delete", "view", "zoom", "display", "section", "spin", "orbit", "select", "inspect", "repeat", "part", "check", "fix", "snapshot"]);

export function isGenericRequest(commands: readonly Command[]): boolean {
  return commands.length > 0 && commands.every((c) => GENERIC_TYPES.has(c.type));
}

/** Does this request make a new part? Only that, or "open Spoken Parts", may start the app. */
export function createsPart(commands: readonly Command[]): boolean {
  return commands.some((c) => c.type === "create");
}

/** Steps back through history, removes steps or swaps the open part: refused on a tab nobody can see. */
export function rewritesHistory(commands: readonly Command[]): boolean {
  return commands.some((c) => c.type === "undo" || c.type === "redo" || c.type === "reset" || c.type === "goto" || c.type === "delete" || (c.type === "part" && c.op !== "list"));
}

/**
 * Do two command lists ask for the same thing in one turn? The hook reads the
 * sentence with the parser; the agent asks for the same wish through a tool,
 * often with different details: an explicit default ("fit clearance"), another
 * way to name the step ("pointer" or "hole" or "last"), one spacing instead of
 * two. One sentence is one request, so the same kinds of command in the same
 * order are the same request.
 */
export function sameRequest(a: readonly Command[], b: readonly Command[]): boolean {
  return a.length > 0 && a.length === b.length && a.every((c, i) => sameCommand(c, b[i]));
}

/**
 * The number that says what the person asked for, per kind of command. When
 * both sides give one and they differ, it is a different request ("extrude
 * 20" is not "extrude 5"). Everything else may differ: defaults, step names,
 * a second spacing.
 */
const LEAD_FIELDS: Partial<Record<Command["type"], string[]>> = {
  create: ["shape", "length", "width"],
  extrude: ["dist"],
  hole: ["spec", "dia"],
  slot: ["len", "wid"],
  pocket: ["w", "h"],
  pattern: ["nx", "ny", "dx"],
  cpattern: ["n"],
  fillet: ["r"],
  chamfer: ["d"],
  kit: ["what"],
  edit: ["spec", "value", "delta", "dir"],
  resize: ["dim", "value", "delta", "dir"],
  part: ["op", "n"],
  move: ["dir", "dist"],
  rotate: ["deg", "axis"],
  mirror: ["axis"],
  orbit: ["dir", "deg"],
  undo: ["n"],
  redo: ["n"],
  view: ["view"],
  inspect: ["q"],
};

/** One command against another: same kind, and no lead number that disagrees. See sameRequest. */
export function sameCommand(a: Command, b: Command): boolean {
  if (a.type !== b.type) return false;
  const ra = a as unknown as Record<string, unknown>;
  const rb = b as unknown as Record<string, unknown>;
  for (const key of LEAD_FIELDS[a.type] ?? []) {
    if (ra[key] !== undefined && rb[key] !== undefined && ra[key] !== rb[key]) return false;
  }
  return true;
}

// The presenter's race clock is the browser shell's, not the parser's (src/app/race.ts holds the same words).
const CLOCK_NOUN = "(?:clock|timer|stopwatch|stop watch|race)";
const CLOCK_WORDS = new RegExp(`^(?:(?:start|begin|run|resume|stop|pause|halt|end|reset|restart|clear|zero|hide)(?: the)?|show(?: me)?(?: the)?) ${CLOCK_NOUN}$`);

/** "Start the clock", "stop the timer": a sentence the app's shell answers, though the parser does not know it. */
export function isClockSentence(text: string): boolean {
  const plain = text.toLowerCase().replace(/\bplease\b/g, " ").replace(/[^a-z ]+/g, " ").replace(/\s+/g, " ").trim();
  return plain !== "" && CLOCK_WORDS.test(plain);
}

const n = (v: number) => String(Math.round(v * 100) / 100);

/**
 * One short line for what a command is about to do, for the moment before
 * the app has answered. Says only what was asked, never that it worked.
 */
export function describeRequest(commands: readonly Command[]): string {
  const one = (c: Command): string => {
    switch (c.type) {
      case "create":
        return c.shape === "stand" ? "a new phone stand" : c.shape === "disc" ? "a new disc" : c.shape === "lbracket" ? "a new L-bracket" : c.length && c.width ? `a new plate ${n(c.length)} by ${n(c.width)}` : "a new plate";
      case "extrude":
        return c.dist < 0 ? `a ${n(-c.dist)} mm cut` : `a ${n(c.dist)} mm extrude`;
      case "hole":
        return c.where.at === "corners" ? `${c.spec ?? "the"} holes in the corners` : `${c.spec ? `an ${c.spec}` : c.dia ? `a ${n(c.dia)} mm` : "a"} hole`;
      case "slot":
        return "a slot";
      case "pocket":
        return "a pocket";
      case "pattern":
        return `a ${c.nx} by ${c.ny} pattern`;
      case "cpattern":
        return `a pattern of ${c.n}`;
      case "fillet":
        return `a ${n(c.r)} mm fillet`;
      case "chamfer":
        return `a ${n(c.d)} mm chamfer`;
      case "kit":
        return c.what === "grid" ? "the kit hole grid" : `a ${c.what === "nema17" ? "NEMA 17" : "NEMA 23"} mount`;
      case "edit":
        return "the change";
      case "resize":
        return `the new ${c.dim}`;
      case "repeat":
        return "another of the same";
      case "part":
        return c.op === "list" ? "the list of parts" : c.op === "delete" ? (c.n ? `deleting part ${c.n}` : "deleting this part") : c.op === "open" && c.n ? `opening part ${c.n}` : `the ${c.op === "prev" ? "previous" : "next"} part`;
      case "delete":
        return "the delete";
      case "move":
        return "the move";
      case "rotate":
        return c.target ? "the turn" : `a ${n(Math.abs(c.deg))}° turn of the part`;
      case "mirror":
        return "the mirror";
      case "script":
        return c.step ? `new code for step ${c.step}` : "the script";
      case "inspect":
        return c.q === "wall" ? "the wall check" : "the measurement";
      case "check":
        return "the design check";
      case "fix":
        return "the fix";
      case "param":
        return "the change";
      case "snapshot":
        return "the picture";
      case "export":
        return `the ${c.formats.map((f) => f.toUpperCase()).join(" and ")} export`;
      default:
        return "that";
    }
  };
  const parts = commands.map(one);
  const text = parts.length > 2 ? `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}` : parts.join(" and ");
  return `Working on ${text || "that"}. Watch the Spoken Parts tab.`;
}

/**
 * The structured commands a tool call stands for. Empty for the two tools
 * that carry no commands (`run_cad_command` sends text, `get_part_state`
 * only reads); use `planTool` to tell those apart.
 */
export function toolToCommands(name: string, args: unknown): Command[] {
  const plan = planTool(name, args);
  return plan.kind === "commands" ? plan.commands : [];
}

// ------------------------------------------------------------------ fast intents

const numSlot = (...examples: string[]): IntentSlot => ({ type: "number", required: true, examples });
const enumSlot = (values: readonly string[]): IntentSlot => ({ type: "enum", required: true, values: [...values] });
const SCOPE = "Only for the part in the Spoken Parts CAD app.";
// A fast intent fills fixed arguments from the words alone: it cannot see the part or the pointer.
// So "this" appears below only where it means a face, an edge or a spot, which the tool passes on as
// "pointer". Where "this" would mean a step ("pattern this", "make this 10 longer" said over a slot),
// the sentence is left to the parser and the agent, which can ask the app what is under the cursor.

export const INTENTS: IntentDef[] = [
  {
    name: "extrude_this",
    tool: "extrude_face",
    description: `Add material to the face the user is pointing at, by a spoken distance in millimetres. ${SCOPE} Not for cutting into the part.`,
    utterances: {
      en: ["Extrude this {distance}", "Extrude this {distance} mil", "Extrude this by {distance} millimeters", "Extrude this face {distance}", "Pull this up {distance}", "Raise this {distance} mil", "Extrude that {distance}"],
    },
    slots: { distance: numSlot("20", "5", "12.5") },
    fixedArgs: { mode: "extrude", face: "pointer" },
    response: { en: "Extruded {distance} mm." },
  },
  {
    name: "cut_this",
    tool: "extrude_face",
    description: `Cut down into the face the user is pointing at, by a spoken depth in millimetres. ${SCOPE} Not for holes, slots or section views.`,
    utterances: {
      en: ["Cut this {distance} deep", "Cut this {distance} mil deep", "Cut this {distance} millimeters deep", "Cut this down {distance}", "Push this in {distance}", "Sink this {distance} mil", "Cut that {distance} deep"],
    },
    slots: { distance: numSlot("2", "1.5", "5") },
    fixedArgs: { mode: "cut", face: "pointer" },
    response: { en: "Cut {distance} mm deep." },
  },
  {
    name: "fillet_these",
    tool: "round_edges",
    description: `Round the edges the user has selected or is pointing at, with a spoken radius in millimetres. ${SCOPE} Speech may write fillet as "fill it" or "filet".`,
    utterances: {
      en: ["Fillet these {size}", "Fillet these, {size} mil", "Fillet these {size} millimeters", "Fillet these edges {size} mil", "Round these {size}", "Fill it these {size} mil", "Fillet those {size}"],
    },
    slots: { size: numSlot("2", "3", "0.5") },
    fixedArgs: { kind: "fillet", edges: "pointer", these: true },
    response: { en: "Filleted, radius {size}." },
  },
  {
    name: "chamfer_these",
    tool: "round_edges",
    description: `Chamfer (bevel) the edges the user has selected or is pointing at, with a spoken size in millimetres. ${SCOPE} Speech may write chamfer as "chamber".`,
    utterances: {
      en: ["Chamfer these {size}", "Chamfer these, {size} mil", "Chamfer these {size} millimeters", "Chamfer these edges {size} mil", "Bevel these {size}", "Chamber these {size} mil", "Chamfer those {size}"],
    },
    slots: { size: numSlot("1", "0.5", "2") },
    fixedArgs: { kind: "chamfer", edges: "pointer", these: true },
    response: { en: "Chamfered, {size} mm." },
  },
  {
    name: "fillet_corners",
    tool: "round_edges",
    description: `Round the upright corner edges of the part with a spoken radius in millimetres. ${SCOPE}`,
    utterances: {
      en: ["Fillet the corners {size}", "Fillet the corners, {size} mil", "Round the corners {size}", "Round the corners {size} millimeters", "Round off the corners {size} mil", "Fillet the vertical edges {size}"],
    },
    slots: { size: numSlot("4", "6", "2") },
    fixedArgs: { kind: "fillet", edges: "vertical" },
    response: { en: "Corners rounded, radius {size}." },
  },
  {
    name: "hole_here_screw",
    tool: "add_hole",
    description: `Drill a clearance hole for a metric screw (M3, M4, M5 ...) where the user is pointing. The slot is the number after the M. ${SCOPE} Speech may write hole as "whole" and M4 as "M 4" or "em four".`,
    utterances: {
      en: ["Hole here, M{metric_size}", "Hole here M {metric_size}", "Put a hole here, M{metric_size}", "Add an M{metric_size} hole here", "Drill an M{metric_size} hole here", "M{metric_size} hole here", "M{metric_size} hole right here", "Whole here M{metric_size}"],
    },
    slots: { metric_size: numSlot("4", "3", "5") },
    fixedArgs: { where: "pointer" },
    response: { en: "M{metric_size} hole added." },
  },
  {
    name: "hole_here_diameter",
    tool: "add_hole",
    description: `Drill a plain hole of a spoken diameter in millimetres where the user is pointing. ${SCOPE} Not when a screw size such as M4 is said.`,
    utterances: {
      en: ["Hole here, {diameter} mil", "Hole here {diameter} millimeters", "Put a {diameter} mil hole here", "Add a {diameter} millimeter hole here", "Drill a {diameter} mil hole here", "{diameter} mil hole right here", "Hole here, {diameter} diameter"],
    },
    slots: { diameter: numSlot("5", "8", "6.5") },
    fixedArgs: { where: "pointer" },
    response: { en: "{diameter} mm hole added." },
  },
  {
    name: "kit_grid_here",
    tool: "add_kit_holes",
    description: `Fill the face the user is pointing at with the hole grid of the robotics kit set in the app (goBILDA, REV or TETRIX). ${SCOPE} Not for a single hole or a motor mount.`,
    utterances: {
      en: ["Add the kit hole pattern to this face", "Add the kit holes here", "Fill this with kit holes", "Fill this face with kit holes", "Add the hole grid to this face", "Add the kit grid here", "Kit holes on this face"],
    },
    fixedArgs: { what: "grid", face: "pointer" },
    response: { en: "Kit hole grid added." },
  },
  {
    name: "corner_holes",
    tool: "add_hole",
    description: `Drill a metric screw clearance hole in each corner of the part. The slot is the number after the M. ${SCOPE}`,
    utterances: {
      en: ["M{metric_size} holes in the corners", "Add M{metric_size} holes in the corners", "Put M{metric_size} holes in each corner", "Put M{metric_size} holes in all four corners", "Corner holes, M{metric_size}", "Four M{metric_size} holes in the corners"],
    },
    slots: { metric_size: numSlot("4", "3", "5") },
    fixedArgs: { where: "corners" },
    response: { en: "M{metric_size} holes in the corners." },
  },
  {
    name: "pattern_that",
    tool: "pattern_feature",
    description: `Repeat the feature just made in a grid: columns by rows at a spoken spacing in millimetres. When two spacings are said, the first is along X and the second along Y. ${SCOPE} Not for circular patterns.`,
    utterances: {
      en: [
        "Pattern that {count_x} by {count_y} at {spacing_x}",
        "Pattern that {count_x} by {count_y} at {spacing_x} by {spacing_y}",
        "Pattern that {count_x} by {count_y} at {spacing_x} by {spacing_y} mil",
        "Pattern that {count_x} by {count_y} at {spacing_x} mil spacing",
        "Pattern it {count_x} by {count_y}, {spacing_x} millimeters apart",
        "Array that {count_x} by {count_y} at {spacing_x} mil",
        "Repeat that {count_x} by {count_y} with {spacing_x} spacing",
      ],
    },
    slots: { count_x: numSlot("2", "4", "3"), count_y: numSlot("2", "3", "4"), spacing_x: numSlot("48", "8", "10"), spacing_y: { type: "number", required: false, examples: ["32", "10", "16"] } },
    response: { en: "Patterned {count_x} by {count_y}." },
  },
  {
    name: "pattern_that_hole",
    tool: "pattern_feature",
    description: `Repeat the most recent hole in a grid: columns by rows at a spoken spacing in millimetres. When two spacings are said, the first is along X and the second along Y. ${SCOPE} Use when the user says "hole".`,
    utterances: {
      en: [
        "Pattern that hole {count_x} by {count_y} at {spacing_x} mil spacing",
        "Pattern that hole {count_x} by {count_y} at {spacing_x}",
        "Pattern that hole {count_x} by {count_y} at {spacing_x} by {spacing_y}",
        "Pattern the hole {count_x} by {count_y}, {spacing_x} millimeters apart",
        "Array that hole {count_x} by {count_y} at {spacing_x} mil",
        "Repeat the hole {count_x} by {count_y} with {spacing_x} spacing",
      ],
    },
    slots: { count_x: numSlot("2", "4", "3"), count_y: numSlot("2", "3", "4"), spacing_x: numSlot("48", "8", "10"), spacing_y: { type: "number", required: false, examples: ["32", "10", "16"] } },
    fixedArgs: { feature: "hole" },
    response: { en: "Hole patterned {count_x} by {count_y}." },
  },
  {
    name: "standard_view",
    tool: "set_view",
    description: `Look at the part from a standard side: top, bottom, front, back, left, right, or iso for the 3D view. ${SCOPE}`,
    utterances: {
      en: ["{view} view", "Show the {view}", "Show me the {view} view", "Go to the {view} view", "Look from the {view}", "Switch to the {view} view"],
    },
    slots: { view: enumSlot(["top", "bottom", "front", "back", "left", "right", "iso"]) },
    response: { en: "Showing the {view} view." },
  },
  {
    name: "flip_it_over",
    tool: "set_view",
    description: `Turn the part over to see its other side. ${SCOPE}`,
    utterances: { en: ["Flip it over", "Flip the part", "Turn it over", "Turn the part over", "Show me the other side", "Flip over"] },
    fixedArgs: { view: "flip" },
    response: { en: "Flipped." },
  },
  {
    name: "zoom_to_fit",
    tool: "set_view",
    description: `Fit the whole part in the view. ${SCOPE}`,
    utterances: { en: ["Zoom to fit", "Zoom fit", "Fit to screen", "Reset the view", "Frame it"] },
    fixedArgs: { view: "fit" },
    response: { en: "Fitted to the view." },
  },
  {
    name: "display_style",
    tool: "set_view",
    description: `Switch how the part is drawn: wireframe, x-ray (see-through) or shaded (normal). ${SCOPE}`,
    utterances: { en: ["{display} mode", "Show {display}", "Switch to {display}", "{display} view", "Make it {display}"] },
    slots: { display: enumSlot(["wireframe", "xray", "shaded"]) },
    response: { en: "Showing it in {display}." },
  },
  {
    name: "section_on",
    tool: "set_view",
    description: `Cut the view open through the middle to see inside the part. Changes the view only, not the part. ${SCOPE}`,
    utterances: { en: ["Section through the middle", "Section view", "Show a cross section", "Cut it in half", "Slice it through the middle", "Let me see inside", "Section it"] },
    fixedArgs: { section: "on" },
    response: { en: "Section on." },
  },
  {
    name: "section_off",
    tool: "set_view",
    description: `Close the section cut and show the whole part again. ${SCOPE}`,
    utterances: { en: ["Section off", "Turn off the section", "Hide the section", "Close the section view", "No more section", "Remove the section"] },
    fixedArgs: { section: "off" },
    response: { en: "Section off." },
  },
  {
    name: "undo",
    tool: "history",
    description: `Undo the last change to the part. ${SCOPE} Use right after a Spoken Parts change, not for undoing work in other apps.`,
    utterances: { en: ["Undo", "Undo that", "Undo the last one", "Undo the last step", "Take that back", "Go back one step"] },
    fixedArgs: { action: "undo" },
    response: { en: "Undone." },
  },
  {
    name: "redo",
    tool: "history",
    description: `Redo the change that was just undone on the part. ${SCOPE}`,
    utterances: { en: ["Redo", "Redo that", "Redo the last step", "Undo the undo"] },
    fixedArgs: { action: "redo" },
    response: { en: "Redone." },
  },
  {
    name: "new_plate",
    tool: "create_part",
    description: `Start a new flat plate from a spoken length, width and thickness in millimetres. ${SCOPE}`,
    utterances: {
      en: [
        "Start a plate {length} by {width}, {thickness} thick",
        "Start a plate {length} by {width}, {thickness} mil thick",
        "Make a plate {length} by {width} by {thickness}",
        "Make me a plate {length} by {width}, {thickness} thick",
        "New plate {length} by {width}, {thickness} millimeters thick",
        "Create a {length} by {width} plate {thickness} thick",
        "Start a plate {length} by {width} and {thickness} thick",
      ],
    },
    slots: { length: numSlot("96", "120", "80"), width: numSlot("64", "40", "80"), thickness: numSlot("3", "6", "4") },
    fixedArgs: { shape: "plate" },
    response: { en: "Plate {length} by {width}, {thickness} thick." },
  },
  {
    name: "new_plate_no_thickness",
    tool: "create_part",
    description: `Start a new flat plate from a spoken length and width in millimetres when no thickness is said. ${SCOPE}`,
    utterances: {
      en: ["Start a plate {length} by {width}", "Make a plate {length} by {width}", "Make me a plate {length} by {width}", "New plate {length} by {width}", "Create a {length} by {width} plate"],
    },
    slots: { length: numSlot("96", "120", "80"), width: numSlot("64", "40", "80") },
    fixedArgs: { shape: "plate" },
    response: { en: "Plate {length} by {width}." },
  },
  {
    name: "make_it_longer",
    tool: "edit_feature",
    description: `Make the part longer by a spoken amount in millimetres. ${SCOPE} Not for shorter, wider or thicker.`,
    utterances: { en: ["Make it {delta} longer", "Make it {delta} mil longer", "Make it {delta} millimeters longer", "Make the plate {delta} longer", "Make the part {delta} mil longer"] },
    slots: { delta: numSlot("10", "20", "5") },
    fixedArgs: { action: "resize", dimension: "length" },
    response: { en: "{delta} mm longer." },
  },
  {
    name: "make_it_wider",
    tool: "edit_feature",
    description: `Make the part wider by a spoken amount in millimetres. ${SCOPE} Not for narrower, longer or thicker.`,
    utterances: { en: ["Make it {delta} wider", "Make it {delta} mil wider", "Make it {delta} millimeters wider", "Make the plate {delta} wider", "Make the part {delta} mil wider"] },
    slots: { delta: numSlot("10", "8", "5") },
    fixedArgs: { action: "resize", dimension: "width" },
    response: { en: "{delta} mm wider." },
  },
  {
    name: "make_it_thicker",
    tool: "edit_feature",
    description: `Make the part thicker by a spoken amount in millimetres. ${SCOPE} Not for thinner, longer or wider.`,
    utterances: { en: ["Make it {delta} thicker", "Make it {delta} mil thicker", "Make it {delta} millimeters thicker", "Make the plate {delta} thicker", "Make the part {delta} mil thicker"] },
    slots: { delta: numSlot("1", "2", "0.5") },
    fixedArgs: { action: "resize", dimension: "thickness" },
    response: { en: "{delta} mm thicker." },
  },
  {
    name: "set_dimension",
    tool: "edit_feature",
    description: `Set the overall length, width, thickness or height of the part to a spoken value in millimetres. ${SCOPE} Not for the size of a hole, fillet or other step.`,
    utterances: {
      en: ["Change the {dimension} to {value}", "Change the {dimension} to {value} mil", "Set the {dimension} to {value}", "Set the {dimension} to {value} millimeters", "Make the {dimension} {value}"],
    },
    // "diameter" is left out: said bare, people mean a hole's diameter, and that is an edit of a step.
    slots: { dimension: enumSlot(["length", "width", "thickness", "height"]), value: numSlot("5", "120", "40") },
    fixedArgs: { action: "resize" },
    response: { en: "{dimension} set to {value}." },
  },
  {
    name: "weight_in_material",
    tool: "inspect_part",
    description: `Say how much the part weighs in a named material. ${SCOPE}`,
    utterances: {
      en: ["How much does it weigh in {material}", "What does it weigh in {material}", "How heavy is it in {material}", "What's the weight in {material}", "How much would it weigh in {material}", "Weight in {material}"],
    },
    slots: { material: enumSlot(MATERIAL_KEYS) },
    fixedArgs: { question: "mass" },
    response: { en: "Weighed in {material}." },
  },
  {
    name: "weight",
    tool: "inspect_part",
    description: `Say how much the part weighs in its current material, when no material is named. ${SCOPE}`,
    utterances: { en: ["How much does it weigh", "What does it weigh", "How heavy is it", "What's the weight", "How much does this part weigh"] },
    fixedArgs: { question: "mass" },
    response: { en: "Weighed." },
  },
  {
    name: "smallest_wall",
    tool: "inspect_part",
    description: `Find the thinnest wall of the part and point to it. ${SCOPE}`,
    utterances: {
      en: ["What is the smallest wall", "What's the thinnest wall", "What's the minimum wall thickness", "Where is the thinnest wall", "How thin is the thinnest wall", "Check the wall thickness"],
    },
    fixedArgs: { question: "wall" },
    response: { en: "Thinnest wall found." },
  },
  {
    name: "overall_size",
    tool: "inspect_part",
    description: `Say the overall size of the part. ${SCOPE}`,
    utterances: { en: ["How big is it", "How big is the part", "What size is it", "What are the dimensions", "What's the overall size"] },
    fixedArgs: { question: "size" },
    response: { en: "Measured." },
  },
  {
    name: "open_app",
    tool: "open_app",
    description: `Open the Spoken Parts CAD app in the browser. ${SCOPE} Only when the user names Spoken Parts.`,
    utterances: { en: ["Open Spoken Parts", "Start Spoken Parts", "Launch Spoken Parts", "Show Spoken Parts", "Bring up Spoken Parts"] },
    response: { en: "Opening Spoken Parts." },
  },
];

/**
 * The tool arguments a fast intent produces once its slots are filled. Slot
 * values arrive as text; number slots become numbers, as VoiceOS does before
 * it checks them against the tool schema.
 */
export function intentArgs(intent: IntentDef, slotValues: Record<string, string | number> = {}): ToolArgs {
  const args: ToolArgs = { ...intent.fixedArgs };
  for (const [key, slot] of Object.entries(intent.slots ?? {})) {
    const v = slotValues[key];
    if (v === undefined) {
      if (slot.required) fail(`Intent ${intent.name} needs a value for {${key}}.`);
      continue;
    }
    if (slot.type === "number") {
      const n = Number(v);
      if (!Number.isFinite(n)) fail(`Intent ${intent.name}: {${key}} must be a number, got "${v}".`);
      args[key] = n;
    } else args[key] = String(v);
  }
  return args;
}

/** Fill the single-brace placeholders of an utterance or response template. */
export function fillTemplate(template: string, values: Record<string, string | number | boolean>): string {
  return template.replace(/\{([^{}]+)\}/g, (whole, key: string) => (key in values ? String(values[key]) : whole));
}

// ------------------------------------------------------------------ speech vocabulary

/**
 * Recognition hints. VoiceOS shares about ten across all enabled apps, taken
 * round-robin by position, so with other apps installed only the first three
 * or four count. So the order is by how badly speech-to-text gets a word wrong
 * and how much the demo needs it:
 *   fillet ("filet", "fill it"), chamfer ("chamber"), M4 ("and four", "M for"),
 *   start a plate ("startup plate", heard on stage), extrude ("exclude"),
 *   counterbore ("counter board"), goBILDA ("go builder"), L-bracket ("el
 *   bracket"), NEMA 17 ("Nima"), Spoken Parts ("broken parts").
 * STL, DXF and the other sizes come after: letters and plain numbers are
 * written right far more often, and the parser forgives "S T L" and "M 3".
 */
export const ASR_VOCABULARY: string[] = [
  "fillet", "chamfer", "M4", "start a plate", "extrude", "counterbore", "goBILDA", "L-bracket", "NEMA 17", "Spoken Parts",
  "STL", "DXF", "kit hole pattern", "M3", "M5", "NEMA 23", "M2", "M2.5", "M6", "M8", "M10", "STEP file", "countersink",
  "wireframe", "x-ray", "cutout", "pocket", "slot", "clearance hole", "tapped hole", "bolt circle", "cross section", "isometric",
  "TETRIX", "REV", "PETG", "PLA", "Delrin", "6061", "polycarbonate", "acrylic", "waterjet", "baseplate",
  "phone stand", "fix it", "check the design", "3D printing", "laser cutting", "tip over",
  // VoiceOS takes 50 at most.
  "CNC",
];

// ------------------------------------------------------------------ preview fixtures

/**
 * Safe sample arguments for every tool, in an order that builds a small part
 * from nothing with no pointer needed, so the verifier can call them one
 * after another. `expectedGlanceBlocks` is the size of the card the server
 * builds itself when the app sends none.
 */
export const PREVIEW: Record<string, { args: ToolArgs; expectedGlanceBlocks: number }> = {
  create_part: { args: { shape: "plate", length: 96, width: 64, thickness: 3, hole_count: 4, screw_size: "M4" }, expectedGlanceBlocks: 3 },
  extrude_face: { args: { distance: 2, face: "top" }, expectedGlanceBlocks: 3 },
  add_hole: { args: { screw_size: "M4", where: "center" }, expectedGlanceBlocks: 3 },
  add_cutout: { args: { kind: "slot", length: 20, width: 5, where: "xy", x: 0, y: 18 }, expectedGlanceBlocks: 3 },
  pattern_feature: { args: { count_x: 2, count_y: 1, spacing_x: 16, feature: "hole" }, expectedGlanceBlocks: 3 },
  round_edges: { args: { kind: "fillet", size: 3, edges: "vertical" }, expectedGlanceBlocks: 3 },
  // Clear of the centre hole, its patterned copy at X 16, the slot and the corner holes made before it.
  add_kit_holes: { args: { what: "nema17", where: "xy", x: -20, y: -6 }, expectedGlanceBlocks: 3 },
  edit_feature: { args: { action: "resize", dimension: "length", delta: 10 }, expectedGlanceBlocks: 3 },
  // Undone by the history call right after it, so the steps after are built on the part as it was.
  rotate_part: { args: { degrees: 90, axis: "z" }, expectedGlanceBlocks: 3 },
  history: { args: { action: "undo" }, expectedGlanceBlocks: 3 },
  set_view: { args: { view: "iso", rotate: "left", degrees: 30 }, expectedGlanceBlocks: 3 },
  inspect_part: { args: { question: "mass", material: "aluminium" }, expectedGlanceBlocks: 3 },
  export_part: { args: { formats: "stl" }, expectedGlanceBlocks: 3 },
  // Corner holes pulled out to the edge, so the fix has something real to repair.
  check_design: { args: { process: "cnc" }, expectedGlanceBlocks: 3 },
  set_parameter: { args: { name: "hole1_inset", value: 3 }, expectedGlanceBlocks: 3 },
  fix_design_issue: { args: { issue: "all" }, expectedGlanceBlocks: 3 },
  lint_for_process: { args: { process: "3d_print" }, expectedGlanceBlocks: 3 },
  auto_fix_for_process: { args: { process: "3d_print" }, expectedGlanceBlocks: 3 },
  list_parameters: { args: {}, expectedGlanceBlocks: 3 },
  look_at_part: { args: { view: "iso" }, expectedGlanceBlocks: 3 },
  get_part_state: { args: {}, expectedGlanceBlocks: 3 },
  run_cad_command: { args: { command: "top view" }, expectedGlanceBlocks: 3 },
  look: { args: { view: "iso" }, expectedGlanceBlocks: 3 },
  run_script: { args: { name: "boss", code: "return makeCylinder(params.r, params.h, [30, 20, 3]);", params: '{"r": 4, "h": 6}' }, expectedGlanceBlocks: 3 },
  open_app: { args: {}, expectedGlanceBlocks: 3 },
};

// ------------------------------------------------------------------ hooks and manifest

/** Reserved MCP tool names VoiceOS calls for hooks. Never listed in the manifest's tools. */
export const HOOK_TOOLS = { transcript: "voiceos_hook_transcript", dictation: "voiceos_hook_dictation" } as const;

/** The preference that switches the hook handling off. Arrives as an environment variable. */
export const FAST_COMMANDS_PREF = "FAST_COMMANDS";
/** The preference (and environment variable) for the turn log, voiceos/src/turnlog.ts: on, off, or a file path. */
export const TURN_LOG_PREF = "SPOKEN_PARTS_TURN_LOG";
export const PORT_ENV = "SPOKEN_PARTS_PORT";
/** The one host the integration server ever calls: the hub on this computer. */
export const HUB_HOST = "127.0.0.1";

/**
 * Apps whose dictation the hook may hear. VoiceOS compares these, lower-cased,
 * with the frontmost app's bundle id and with nothing else. On macOS that is
 * the bundle id. On Windows, VoiceOS 0.1.43 reports no bundle id at all (only
 * the process name, as the app name), so there the dictation hook is never
 * called and dictation reaches Spoken Parts as text pasted into its command
 * bar. The Windows spellings are kept for the day VoiceOS sends one.
 */
export const DICTATION_APPS: string[] = [
  "com.google.chrome", "com.microsoft.edgemac", "com.apple.safari", "company.thebrowser.browser", "org.mozilla.firefox", "com.brave.browser",
  "com.operasoftware.opera", "com.vivaldi.vivaldi",
  "chrome.exe", "msedge.exe", "firefox.exe", "brave.exe", "arc.exe", "opera.exe", "vivaldi.exe",
  "chrome", "msedge", "firefox",
];

// ------------------------------------------------------------------ hook gate

/** The frontmost app as a hook payload gives it (`frontmostApp` or `targetApp`). Either field may be missing. */
export interface HookApp {
  bundleId?: string | null;
  name?: string | null;
}

// Whole words only: "arc" is also inside ArcGIS and Search, "edge" inside Knowledge.
const BROWSER_WORDS: RegExp[] = [
  /^(?:google)?chrome(?:canary|beta|dev)?$/, /^chromium$/, /^(?:ms|microsoft)?edge(?:mac|beta|dev|canary)?$/, /^firefox(?:developeredition|nightly)?$/,
  /^brave(?:browser)?$/, /^arc$/, /^thebrowser$/, /^safari(?:technologypreview)?$/, /^opera(?:gx|software)?$/, /^vivaldi$/,
];

const HOST_SHAPE = /^(?:localhost|\d{1,3}(?:\.\d{1,3}){1,3}|\[?[0-9a-f]*:[0-9a-f:]+\]?|(?:[a-z0-9-]+\.)+[a-z]{2,})$/;

/**
 * The website in front, when the app name is one. Where VoiceOS can read the
 * address bar it replaces the app name with the site's registrable domain
 * ("github.com"), so a name shaped like a host means a browser. Null otherwise.
 */
export function frontSite(app: HookApp | null | undefined): string | null {
  const name = typeof app?.name === "string" ? app.name.trim() : "";
  if (!name || name !== name.toLowerCase() || /\.(?:exe|app)$/.test(name)) return null;
  return HOST_SHAPE.test(name) ? name : null;
}

/**
 * True when that site is Spoken Parts itself. The app is only ever served
 * from this computer. "0.1" is what VoiceOS makes of 127.0.0.1: it keeps the
 * last two labels of any host whose ending is not a known domain suffix.
 */
export function isLocalSite(site: string): boolean {
  return site === "localhost" || site === "0.1" || /^127(?:\.\d{1,3}){3}$/.test(site) || site.replace(/[[\]]/g, "") === "::1";
}

/** Is the frontmost app a web browser? Chrome, Edge, Firefox, Brave, Arc, Safari, Opera or Vivaldi, by bundle id or by name. */
export function isBrowserApp(app: HookApp | null | undefined): boolean {
  if (!app || typeof app !== "object") return false;
  for (const raw of [app.bundleId, app.name]) {
    if (typeof raw !== "string") continue;
    if (raw.toLowerCase().split(/[^a-z0-9]+/).some((word) => BROWSER_WORDS.some((re) => re.test(word)))) return true;
  }
  return frontSite(app) !== null;
}

/**
 * May a hook take this sentence for Spoken Parts? Only when its tab has
 * focus, or is on screen while a web browser is the frontmost app. Anything
 * else belongs to whatever the person is really working in.
 *
 * Two more things rule a sentence out when the tab does not have focus:
 * VoiceOS naming another website as the page in front (the person is
 * reading that page), and a generic request ("undo", "top", "never mind",
 * "how big is it") that could as well be meant for whatever is in front.
 * Pass the parsed commands to apply the second rule.
 */
export function hookTakes(
  _event: "transcript" | "dictation",
  tab: { focused: boolean; visible: boolean },
  app: HookApp | null | undefined,
  commands?: readonly Command[],
): boolean {
  if (tab.focused) return true;
  if (!tab.visible || !isBrowserApp(app)) return false;
  const site = frontSite(app);
  if (site !== null && !isLocalSite(site)) return false;
  if (commands && isGenericRequest(commands)) return false;
  return true;
}

/**
 * Was a tool call for a generic request ("undo", "top view", "delete that")
 * most likely meant for another app? Fast intents match words, not intent: an
 * "Undo" said in VS Code can arrive here as history undo. The turn's
 * transcript hook knows which app was in front when it was said. When that was
 * not a web browser, the tab does not have focus and the sentence does not name
 * Spoken Parts, leave the part alone. A browser in front is let through, since
 * the VoiceOS overlay can take focus from the tab while the person talks to it.
 * Questions stay allowed: answering one changes nothing.
 */
export function meantForAnotherApp(
  commands: readonly Command[],
  turn: { front: HookApp | null; namesApp: boolean } | null,
  tab: { focused: boolean },
): boolean {
  if (!turn || turn.namesApp || tab.focused) return false;
  if (!turn.front || (!turn.front.name && !turn.front.bundleId) || isBrowserApp(turn.front)) return false;
  return isGenericRequest(commands) && commands.some((c) => c.type !== "inspect");
}

export const INTEGRATION_ID = "com.spokenparts.cad";

export function buildManifest(opts: { version: string }): Record<string, unknown> {
  return {
    schemaVersion: 1,
    id: INTEGRATION_ID,
    version: opts.version,
    name: "Spoken Parts",
    summary: "Voice CAD for plates and brackets. Listens to your agent requests and browser dictation to run CAD commands in its open tab.",
    description: [
      "Model plates and brackets by voice. The mouse says where, your voice says what and how much.",
      "",
      'Hover a face and say "extrude this 20". Click a few edges and say "fillet these, 2 mil". Point and say "hole here, M4". Then "pattern that 4 by 3 at 8", "how much does it weigh in aluminium" and "export the STL".',
      "",
      "Every step is a parameter you can change later (\"make it 10 longer\", \"make that hole M5\") and one word undoes it.",
      "",
      "**What it hears.** This app is given what you say to VoiceOS in Agent Mode, and what you dictate while a web browser is in front. It acts only on CAD commands, and only while the Spoken Parts tab has focus or is on screen with a browser in front; then the command runs at once, without waiting for the agent. Everything else is passed on untouched. It talks only to the Spoken Parts app on this computer (127.0.0.1); nothing leaves it. Turn this off any time with the Fast commands switch or the Transcript access toggle.",
    ].join("\n"),
    icon: "icon.png",
    categories: ["Design", "Engineering", "Productivity"],
    supportedPlatforms: ["darwin", "win32"],
    publisher: { id: "spokenparts", name: "Spoken Parts" },
    runtime: { kind: "local-mcp", command: "bun", args: ["server.ts"] },
    permissions: [
      { kind: "transcript", scope: "all" },
      // VoiceOS 0.1.43 does not hold a local server to this list (it starts the process with no sandbox and
      // only shows the hosts to the user), so the list is a statement, and it states exactly what the server calls.
      { kind: "network", domains: [HUB_HOST] },
    ],
    preferences: [
      {
        name: FAST_COMMANDS_PREF,
        title: "Fast commands",
        description: "Run short CAD commands the moment you stop speaking, while the Spoken Parts tab is open. Off sends everything through the agent.",
        type: "boolean",
        default: true,
      },
      {
        name: TURN_LOG_PREF,
        title: "Keep a command log",
        description: "Write each CAD sentence and the tool calls VoiceOS made for it to .spoken-parts/voiceos-turns.jsonl in your user folder, to check how well commands are understood. Only sentences Spoken Parts took part in. Stays on this computer.",
        type: "boolean",
        default: true,
      },
    ],
    setupGuide: {
      title: "Set up Spoken Parts",
      blocks: [
        { type: "heading", text: "1. Open the app" },
        { type: "text", text: 'Say "start a plate 96 by 64, 3 thick". Spoken Parts opens in your browser by itself and draws the plate. Keep that tab open while you work.' },
        { type: "heading", text: "2. Point and speak" },
        { type: "text", text: 'Hover a face and say "extrude this 20". Click a few edges and say "fillet these, 2 mil". Point at a spot and say "hole here, M4".' },
        { type: "heading", text: "3. Change your mind" },
        { type: "text", text: 'Say "undo", "make it 10 longer" or "make that hole M5". Every step stays editable.' },
        { type: "heading", text: "4. Check and export" },
        { type: "text", text: 'Ask "how much does it weigh in aluminium" or "what is the smallest wall", then say "export the STL" or "export the DXF and send it to the team".' },
        { type: "heading", text: "What it hears" },
        { type: "text", text: "Spoken Parts is given what you say in Agent Mode. While its tab has focus, or is on screen with a browser in front, CAD commands run at once. Everything else passes through untouched. Switch Fast commands off to stop this." },
      ],
    },
    tools: TOOLS.map((t) => (t.confirmation ? { name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema, confirmation: t.confirmation } : { name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema })),
    hooks: {
      transcript: {},
      dictation: { apps: DICTATION_APPS },
    },
    intents: INTENTS,
    asr: { vocabulary: ASR_VOCABULARY },
  };
}

/** The preview fixture file VoiceOS and the verifier read: sample inputs for every tool. */
export function buildPreview(): Record<string, unknown> {
  return { schemaVersion: 1, tools: PREVIEW };
}
