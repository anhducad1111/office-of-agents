import React, { useEffect, useMemo, useRef } from 'react';
import { useFrame } from '@react-three/fiber';
import * as THREE from 'three';
import type { HandoffPulse } from '../../shared/types';
import { GM_DESK_POS, PROVIDER_COLORS, type AgentPlacement, type Vec3 } from './roomLayout';

interface HierarchyLinksProps {
  placements: AgentPlacement[];
  handoffs: HandoffPulse[];
  linksMode: 'selected' | 'all' | 'off';
  selectedAgentId: string | null;
}

interface LinkCurve {
  key: string;
  curve: THREE.QuadraticBezierCurve3;
  color: string;
  highlighted: boolean;
}

const PULSE_GEO = new THREE.SphereGeometry(0.11, 10, 10);
const PULSE_MAT = new THREE.MeshBasicMaterial({ color: '#ffffff' });
const MAX_PULSES = 32;

function toVec3(p: Vec3, y = 0.07): THREE.Vector3 {
  return new THREE.Vector3(p.x, y, p.z);
}

const HierarchyLinksImpl: React.FC<HierarchyLinksProps> = ({
  placements,
  handoffs,
  linksMode,
  selectedAgentId,
}) => {
  const pulseMeshRef = useRef<THREE.InstancedMesh>(null);
  const scratchObj = useMemo(() => new THREE.Object3D(), []);
  const scratchPos = useMemo(() => new THREE.Vector3(), []);
  const scratchColor = useMemo(() => new THREE.Color(), []);

  const posMap = useMemo(() => {
    const map = new Map<string, AgentPlacement>();
    for (const p of placements) map.set(p.agent.id, p);
    return map;
  }, [placements]);

  const relatedIds = useMemo(() => {
    const set = new Set<string>();
    if (!selectedAgentId) return set;
    let cur = posMap.get(selectedAgentId);
    while (cur) {
      set.add(cur.agent.id);
      const pid = cur.agent.parentAgentId || cur.agent.hierarchy?.parentAgentId;
      cur = pid ? posMap.get(pid) : undefined;
    }
    for (const p of placements) {
      const pid = p.agent.parentAgentId || p.agent.hierarchy?.parentAgentId;
      if (pid === selectedAgentId || (pid && set.has(pid))) {
        set.add(p.agent.id);
      }
    }
    return set;
  }, [placements, posMap, selectedAgentId]);

  const links = useMemo<LinkCurve[]>(() => {
    if (linksMode === 'off') return [];
    const list: LinkCurve[] = [];

    for (const p of placements) {
      // Only show connector lines for agents currently seated at a desk (hide for rest/meeting/attention)
      if (p.agent.zone !== 'desk') continue;

      const color = p.agent.squadColor || PROVIDER_COLORS[p.agent.provider].primary;
      if (p.agent.isPinnedSenior) {
        const start = new THREE.Vector3(GM_DESK_POS.x, GM_DESK_POS.y + 0.06, GM_DESK_POS.z + 0.55);
        const end = toVec3(p.targetPosition, 0.06);
        const mid = start.clone().lerp(end, 0.5);
        mid.y = Math.max(start.y, end.y) + 0.16;
        const highlighted =
          linksMode === 'all' || !selectedAgentId || relatedIds.has(p.agent.id);
        list.push({
          key: `dir-${p.agent.id}`,
          curve: new THREE.QuadraticBezierCurve3(start, mid, end),
          color,
          highlighted,
        });
        continue;
      }

      const parentId = p.agent.parentAgentId || p.agent.hierarchy?.parentAgentId;
      if (!parentId) continue;
      const parentPlacement = posMap.get(parentId);
      if (!parentPlacement || parentPlacement.agent.zone !== 'desk') continue;

      const start = toVec3(parentPlacement.targetPosition, 0.06);
      const end = toVec3(p.targetPosition, 0.06);
      const mid = start.clone().lerp(end, 0.5);
      mid.y = 0.24;
      const highlighted =
        linksMode === 'all' ||
        (Boolean(selectedAgentId) && (relatedIds.has(p.agent.id) || relatedIds.has(parentId)));
      list.push({
        key: `${parentId}->${p.agent.id}`,
        curve: new THREE.QuadraticBezierCurve3(start, mid, end),
        color,
        highlighted,
      });
    }
    return list;
  }, [linksMode, placements, posMap, relatedIds, selectedAgentId]);

  const pulseRoutes = useMemo(() => {
    const routes: Array<{ curve: THREE.QuadraticBezierCurve3; color: string }> = [];
    for (const h of handoffs) {
      const fromPlacement = h.fromAgentId.startsWith('director:') ? null : posMap.get(h.fromAgentId);
      if (fromPlacement && fromPlacement.agent.zone !== 'desk') continue;
      const fromPos =
        h.fromAgentId.startsWith('director:')
          ? new THREE.Vector3(GM_DESK_POS.x, GM_DESK_POS.y + 0.3, GM_DESK_POS.z + 0.55)
          : fromPlacement
            ? toVec3(fromPlacement.targetPosition, 0.35)
            : null;
      const toPlacement = posMap.get(h.toAgentId);
      if (!fromPos || !toPlacement || toPlacement.agent.zone !== 'desk') continue;
      const toPos = toVec3(toPlacement.targetPosition, 0.35);
      const mid = fromPos.clone().lerp(toPos, 0.5);
      mid.y = 0.85;
      routes.push({
        curve: new THREE.QuadraticBezierCurve3(fromPos, mid, toPos),
        color: toPlacement.agent.squadColor || PROVIDER_COLORS[toPlacement.agent.provider].primary,
      });
      if (routes.length >= MAX_PULSES) break;
    }
    return routes;
  }, [handoffs, posMap]);

  useFrame(({ clock }) => {
    const mesh = pulseMeshRef.current;
    if (!mesh) return;
    const t = clock.getElapsedTime();
    let count = 0;

    for (let i = 0; i < pulseRoutes.length && count < MAX_PULSES; i++) {
      const route = pulseRoutes[i];
      const phase = (t * 0.65 + i * 0.23) % 1;
      route.curve.getPoint(phase, scratchPos);
      const scale = 0.75 + Math.sin(phase * Math.PI) * 0.5;
      scratchObj.position.copy(scratchPos);
      scratchObj.scale.setScalar(scale);
      scratchObj.updateMatrix();
      mesh.setMatrixAt(count, scratchObj.matrix);
      scratchColor.set(route.color);
      mesh.setColorAt(count, scratchColor);
      count += 1;
    }

    mesh.count = count;
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  });

  const lineObjects = useMemo(() => {
    return links.map((link) => {
      const pts = link.curve.getPoints(16);
      const geo = new THREE.BufferGeometry().setFromPoints(pts);
      const mat = new THREE.LineBasicMaterial({
        color: link.color,
        transparent: true,
        opacity: link.highlighted ? 0.62 : 0.14,
      });
      return { key: link.key, geo, mat, line: new THREE.Line(geo, mat) };
    });
  }, [links]);

  useEffect(() => {
    return () => {
      for (const item of lineObjects) {
        item.geo.dispose();
        item.mat.dispose();
      }
    };
  }, [lineObjects]);

  return (
    <group>
      {lineObjects.map((item) => (
        <primitive key={item.key} object={item.line} />
      ))}
      <instancedMesh
        ref={pulseMeshRef}
        args={[PULSE_GEO, PULSE_MAT, MAX_PULSES]}
        frustumCulled={false}
      />
    </group>
  );
};

export const HierarchyLinks = React.memo(HierarchyLinksImpl);
