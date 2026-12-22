import { Raycaster, Sphere, Vector2, Vector3, type Object3D, type PerspectiveCamera } from "three";
import type { Body } from "./spaceFlight";

type Bounds = Pick<DOMRect, "left" | "top" | "width" | "height">;
type Target = { body: Body; object: Object3D; radius: number };

// All three are direct children of the scene. Use the last displayed sizes,
// including the tour's depth compression, view offset and demonstration scale.
// Neither the corona, the atmosphere, nor mesh tessellation affects selection.
export function skyPicker(camera: PerspectiveCamera, targets: Target[]) {
  const caster = new Raycaster(), pointer = new Vector2(), sphere = new Sphere();
  const point = new Vector3(), projected = new Vector3();

  function nearest(x: number, y: number) {
    caster.setFromCamera(pointer.set(x,y),camera);
    let best = Infinity, hit: Body | undefined;
    for (const {body,object,radius} of targets) {
      if (!object.visible) continue;
      sphere.set(object.position,radius*object.scale.x);
      if (sphere.radius<=0 || !caster.ray.intersectSphere(sphere,point)) continue;
      const distance = point.distanceToSquared(caster.ray.origin);
      if (distance>=best) continue;
      const z = point.project(camera).z;
      if (z < -1 || z > 1) continue;
      best=distance;
      hit=body;
    }
    return hit;
  }

  return (x: number, y: number, rect: Bounds, touch: boolean) => {
    const {left,top,width,height}=rect;
    if (width<=0 || height<=0) return;
    const u=2*(x-left)/width-1, v=1-2*(y-top)/height;
    if (Math.abs(u)>1 || Math.abs(v)>1) return;

    // A surface under the pointer always wins over a nearby small target.
    const exact=nearest(u,v);
    if (exact) return exact;
    let best=touch ? 22 : 12, candidate: Body | undefined;
    for (const {body,object} of targets) {
      if (!object.visible) continue;
      const p=projected.copy(object.position).project(camera);
      if (Math.abs(p.x)>1 || Math.abs(p.y)>1 || p.z< -1 || p.z>1) continue;
      const d=Math.hypot((p.x-u)*width,(p.y-v)*height)/2;
      // Never expand a fully occluded target, even at the limb of Earth.
      if (d>=best || nearest(p.x,p.y)!==body) continue;
      best=d;
      candidate=body;
    }
    return candidate;
  };
}

export type SkyPress = { body: Body; id: number; x: number; y: number; time: number };
export function isSkyTap(start: SkyPress, e: Pick<PointerEvent,"type"|"pointerId"|"clientX"|"clientY"|"timeStamp">) {
  return e.type==="pointerup" && start.id===e.pointerId && e.timeStamp>=start.time && e.timeStamp-start.time<600 &&
    Math.hypot(e.clientX-start.x,e.clientY-start.y)<6;
}
