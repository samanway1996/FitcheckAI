import { useEffect, useRef, useState } from 'react';

const units = { mm: 1, cm: 10, m: 1000, in: 25.4 };
const axes = ['width', 'depth', 'height'];
const faces = [[0, 1, 3, 2], [4, 5, 7, 6], [0, 1, 5, 4], [2, 3, 7, 6], [0, 2, 6, 4], [1, 3, 7, 5]];
const colors = ['#8ac8bb', '#72b4a9', '#c2e9dc', '#467c74', '#65ab9e', '#52958b'];

export function exactPlacement(confirmed) {
  const measurements = axes.map(axis => confirmed?.[`placement_${axis}`]);
  if (!measurements.every(value => value && units[value.unit] && Number(value.low) > 0 &&
    (value.high == null || Number(value.low) === Number(value.high)))) return null;
  return Object.fromEntries(axes.map((axis, index) => {
    const { low, unit } = measurements[index];
    return [axis, Number(low) * units[unit]];
  }));
}

function vertices({ width, depth, height }, angle) {
  const sine = Math.sin(angle);
  const cosine = Math.cos(angle);
  return Array.from({ length: 8 }, (_, index) => {
    const x = width * (index & 1 ? 0.5 : -0.5);
    const z = depth * (index & 2 ? 0.5 : -0.5);
    const y = index & 4 ? -height : 0;
    const depthAfterRotation = x * sine + z * cosine;
    return [x * cosine - z * sine, y * 0.86 + depthAfterRotation * 0.5, depthAfterRotation * 0.86 - y * 0.5];
  });
}

function draw(canvas, space, shape, angle, fails) {
  const context = canvas.getContext('2d');
  const { width, height } = canvas;
  const room = vertices(space, angle);
  const appliance = vertices(shape, angle);
  const points = room.concat(appliance);
  const minimum = [0, 1].map(axis => Math.min(...points.map(vertex => vertex[axis])));
  const maximum = [0, 1].map(axis => Math.max(...points.map(vertex => vertex[axis])));
  const scale = Math.min((width - 80) / (maximum[0] - minimum[0]), (height - 58) / (maximum[1] - minimum[1]));
  const center = minimum.map((value, axis) => (value + maximum[axis]) / 2);
  function path(polygon) {
    context.beginPath();
    polygon.forEach(([x, y], index) => {
      const point = [(x - center[0]) * scale + width / 2, (y - center[1]) * scale + height / 2];
      if (index) context.lineTo(...point);
      else context.moveTo(...point);
    });
    context.closePath();
  }

  context.clearRect(0, 0, width, height);
  context.lineWidth = 2;
  const surfaces = faces.map((face, index) => {
    const polygon = face.map(vertex => appliance[vertex]);
    const distance = polygon.reduce((sum, vertex) => sum + vertex[2], 0);
    return { polygon, distance, color: colors[index] };
  }).sort((left, right) => left.distance - right.distance);
  for (const surface of surfaces) {
    path(surface.polygon);
    context.fillStyle = fails ? '#e19783' : surface.color;
    context.fill();
    context.strokeStyle = fails ? '#9c4d3b' : '#34645a';
    context.stroke();
  }
  context.setLineDash([7, 6]);
  context.strokeStyle = '#3c646c';
  for (const face of faces) {
    path(face.map(vertex => room[vertex]));
    context.stroke();
  }
  context.setLineDash([]);
}

const cm = value => Number((value / 10).toFixed(2));

export function PlacementPreview({ sku, space }) {
  const [angle, setAngle] = useState(0.6);
  const canvas = useRef(null);
  const usesNiche = sku.formFactor === 'built-in' || sku.installationType === 'built-in';
  const shape = (usesNiche && sku.placementMm) || sku.productMm;
  const fails = axes.some(axis => space[axis] < shape[axis]) || sku.checks.some(
    check => check.field.startsWith('placement_') && check.status === 'FAIL');

  useEffect(() => { draw(canvas.current, space, shape, angle, fails); }, [space, shape, angle, fails]);

  return <section className="placement-preview" aria-label="3D placement preview">
    <h3>3D placement preview</h3>
    <canvas ref={canvas} width="640" height="370" role="img" aria-label={`${sku.name} inside the measured space`} />
    <div className="placement-rotation">
      <button type="button" aria-label="Rotate left" onClick={() => setAngle(value => value - Math.PI / 8)}>↶ Rotate</button>
      <button type="button" aria-label="Rotate right" onClick={() => setAngle(value => value + Math.PI / 8)}>Rotate ↷</button>
    </div>
    <p>Dashed outline · measured space ({axes.map(axis => cm(space[axis])).join(' × ')} cm)</p>
    <p>Solid shape · {usesNiche ? 'installation envelope' : 'appliance body'}</p>
    {fails && <p className="error">The measured space is outside this model’s size or installation limits.</p>}
  </section>;
}
