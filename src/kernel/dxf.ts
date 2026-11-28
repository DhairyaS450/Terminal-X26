// Flat-profile DXF for laser, waterjet and router work: the part sliced
// through its first layer of material, which carries every through feature
// and none of the shallow blind ones, which is what a 2D cutter can make.

import * as r from "replicad";
import { circleFrom3 } from "../core/geom";
import type { Vec3 } from "../core/types";

const f = (n: number) => (Math.abs(n) < 1e-9 ? "0.0" : n.toFixed(4));

function pt(v: r.Vector): Vec3 {
  const t = v.toTuple();
  v.delete();
  return t;
}

/** What the profile search needs to know about one face, read straight from its surface. */
interface FaceFacts {
  face: r.Face;
  kind: "plane" | "cylinder" | "other";
  /** How upright the plane's normal or the cylinder's axis is: 1 along Z, 0 across it (sign not kept). */
  axisZ: number;
  /** For a plane: its height (meaningful when it is horizontal). */
  z: number;
}

/**
 * Every face of a shape once, with its surface facts. replicad's `faces`
 * compares each pair to drop repeats and its `center` integrates the face;
 * on a plate with a few hundred holes those two cost most of the export.
 */
function facesOf(shape: r.Shape3D): FaceFacts[] {
  const oc = r.getOC();
  const ta = oc.TopAbs_ShapeEnum;
  const st = oc.GeomAbs_SurfaceType;
  const explorer = new oc.TopExp_Explorer(shape.wrapped, ta.TopAbs_FACE, ta.TopAbs_SHAPE);
  const seen = new Map<number, r.Face[]>();
  const out: FaceFacts[] = [];
  try {
    while (explorer.More()) {
      const item = explorer.Current();
      const hash = oc.ReplicadShapeHasher.HashCode(item, 2147483647);
      const bucket = seen.get(hash) ?? [];
      if (bucket.some((f) => f.wrapped.IsSame(item))) {
        item.delete();
      } else {
        const face = new r.Face(oc.TopoDS.Face(item));
        item.delete();
        bucket.push(face);
        seen.set(hash, bucket);
        const s = new oc.BRepAdaptor_Surface(face.wrapped, false);
        try {
          const type = s.GetType();
          if (type === st.GeomAbs_Plane) {
            const pl = s.Plane();
            const ax = pl.Axis();
            const d = ax.Direction();
            const loc = pl.Location();
            out.push({ face, kind: "plane", axisZ: Math.abs(d.Z()), z: loc.Z() });
            for (const x of [loc, d, ax, pl]) x.delete();
          } else if (type === st.GeomAbs_Cylinder) {
            const cy = s.Cylinder();
            const ax = cy.Axis();
            const d = ax.Direction();
            out.push({ face, kind: "cylinder", axisZ: Math.abs(d.Z()), z: 0 });
            for (const x of [d, ax, cy]) x.delete();
          } else out.push({ face, kind: "other", axisZ: 0, z: 0 });
        } finally {
          s.delete();
        }
      }
      explorer.Next();
    }
  } finally {
    explorer.delete();
  }
  return out;
}

const horizontal = (f: FaceFacts) => f.kind === "plane" && f.axisZ > 1 - 1e-9;
/** Upright: a wall whose every point faces sideways. */
const upright = (f: FaceFacts) => (f.kind === "plane" && f.axisZ < 1e-9) || (f.kind === "cylinder" && f.axisZ > 1 - 1e-9);

/** The flat faces at height z facing up or down, largest first. */
function flatAt(faces: FaceFacts[], z: number, up: boolean): r.Face[] {
  const out: { face: r.Face; area: number }[] = [];
  for (const f of faces) {
    if (!horizontal(f) || Math.abs(f.z - z) > 1e-3) continue;
    const n = pt(f.face.normalAt());
    if (up ? n[2] < 0.99 : n[2] > -0.99) continue;
    const b = f.face.boundingBox.bounds;
    out.push({ face: f.face, area: (b[1][0] - b[0][0]) * (b[1][1] - b[0][1]) });
  }
  return out.sort((a, b) => b.area - a.area).map((x) => x.face);
}

/**
 * The profile to cut: the part sliced halfway up its first layer of material,
 * from the bottom to the lowest face that looks up. That slice has every
 * through feature at its true size and the full outline even when the bottom
 * edges are chamfered or rounded, while shallow pockets and counterbores from
 * either side are not in it. An L-bracket gives its base leg.
 *
 * A part that is one straight extrusion (flat top and bottom, every other
 * face upright: a plate with through holes, slots and rounded corners) has
 * that slice already as its bottom face, so the slow slicing is skipped.
 */
function profileFaces(shape: r.Shape3D, faces: FaceFacts[], spare: r.AnyShape[]): r.Face[] {
  const [min, max] = shape.boundingBox.bounds;
  const atEnd = (f: FaceFacts) => Math.abs(f.z - min[2]) < 1e-6 || Math.abs(f.z - max[2]) < 1e-6;
  if (faces.every((f) => (horizontal(f) && atEnd(f)) || upright(f))) {
    const bottom = flatAt(faces, min[2], false);
    if (bottom.length === 1) return bottom;
  }
  let firstUp = max[2];
  for (const f of faces) {
    if (!horizontal(f) || f.z <= min[2] + 1e-3 || f.z >= firstUp) continue;
    if (pt(f.face.normalAt())[2] > 0.99) firstUp = f.z;
  }
  const z = (min[2] + firstUp) / 2;
  try {
    const pad = 10;
    const slab = r.makeBox([min[0] - pad, min[1] - pad, min[2] - pad], [max[0] + pad, max[1] + pad, z]);
    const cut = shape.intersect(slab);
    spare.push(slab, cut);
    const sliced = facesOf(cut);
    spare.push(...sliced.map((f) => f.face));
    const found = flatAt(sliced, z, true);
    if (found.length) return found;
  } catch {
    // Fall through to the bottom face.
  }
  const bottom = flatAt(faces, min[2], false);
  if (!bottom.length) throw new ProfileError("This part has no flat profile to export as a DXF.");
  return [bottom[0]];
}

/** A DXF problem worth telling the person about, as it stands. */
export class ProfileError extends Error {}

export function toDXF(shape: r.Shape3D): string {
  const faces = facesOf(shape);
  const spare: r.AnyShape[] = faces.map((x) => x.face);
  try {
    return writeDXF(profileFaces(shape, faces, spare));
  } finally {
    for (const s of spare) {
      try {
        s.delete();
      } catch {
        // Already freed by the kernel call that used it.
      }
    }
  }
}

function writeDXF(profile: r.Face[]): string {
  const ent: string[] = [];
  const line = (a: Vec3, b: Vec3) => ent.push("0", "LINE", "8", "0", "10", f(a[0]), "20", f(a[1]), "30", "0.0", "11", f(b[0]), "21", f(b[1]), "31", "0.0");
  const edges = profile.flatMap((face) => face.edges);
  for (const e of edges) {
    const type = e.geomType;
    if (type === "LINE") {
      line(pt(e.startPoint), pt(e.endPoint));
      continue;
    }
    if (type === "CIRCLE") {
      const a = pt(e.pointAt(0));
      const m = pt(e.pointAt(0.5));
      const b = pt(e.pointAt(1));
      const circ = circleFrom3(pt(e.pointAt(0.05)), pt(e.pointAt(0.4)), pt(e.pointAt(0.75)));
      if (circ) {
        const { center, r: rad } = circ;
        if (e.isClosed) {
          ent.push("0", "CIRCLE", "8", "0", "10", f(center[0]), "20", f(center[1]), "30", "0.0", "40", f(rad));
          continue;
        }
        const ang = (p: Vec3) => ((Math.atan2(p[1] - center[1], p[0] - center[0]) * 180) / Math.PI + 360) % 360;
        const a0 = ang(a);
        const am = ang(m);
        const a1 = ang(b);
        // DXF arcs run counter-clockwise: keep the order that passes through the midpoint.
        const ccw = (am - a0 + 360) % 360 < (a1 - a0 + 360) % 360;
        const [s, t] = ccw ? [a0, a1] : [a1, a0];
        ent.push("0", "ARC", "8", "0", "10", f(center[0]), "20", f(center[1]), "30", "0.0", "40", f(rad), "50", f(s), "51", f(t));
        continue;
      }
    }
    // Anything else: a fine polyline.
    const steps = 24;
    let prev = pt(e.pointAt(0));
    for (let i = 1; i <= steps; i++) {
      const next = pt(e.pointAt(i / steps));
      line(prev, next);
      prev = next;
    }
  }
  for (const e of edges) e.delete();

  return [
    "0", "SECTION", "2", "HEADER",
    "9", "$ACADVER", "1", "AC1009",
    "9", "$INSUNITS", "70", "4",
    "9", "$MEASUREMENT", "70", "1",
    "0", "ENDSEC",
    "0", "SECTION", "2", "ENTITIES",
    ...ent,
    "0", "ENDSEC",
    "0", "EOF",
    "",
  ].join("\n");
}
