const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const path = require('node:path');
const source = fs.readFileSync(process.argv[2] || path.join(__dirname, 'navidrive.js'), 'utf8');
function extract(name) {
  const start = source.indexOf(`function ${name}(`);
  const next = source.indexOf('\nfunction ', start + 1);
  return source.slice(start, next < 0 ? undefined : next);
}
// Load the production animation and geometry without starting the application.
const motion = source.slice(source.indexOf('function routeBearing('), source.indexOf('\ninitializeNavigation();'));
const geometry = ['pointAtProgress', 'distanceMeters', 'bearingBetween', 'buildCumulativeDistances'].map(extract).join('\n');
const context = vm.createContext({ assert, console });
vm.runInContext(`
let now=0, queue=new Map(), seq=0;
const performance={now:()=>now};
const requestAnimationFrame=fn=>{queue.set(++seq,fn);return seq;};
const cancelAnimationFrame=id=>queue.delete(id);
let liveMotionFrame=null, displayedVehicle=null, lastFixTime=null, followingVehicle=true;
let camera=0;
const map={getBearing:()=>camera};
const vehicleMarker={setLngLat(){return this},setRotation(){return this}};
function followVehicle(p,b){camera=b;}
let activeLine=[{latitude:22.3,longitude:114.2},{latitude:22.3005,longitude:114.2},{latitude:22.3005,longitude:114.2005}];
${geometry}
let cumulative=buildCumulativeDistances(activeLine);
${motion}
function advance(ms){const end=now+ms;while(now<end){now=Math.min(end,now+16);const batch=[...queue.values()];queue.clear();batch.forEach(fn=>fn(now));}}
function fix(progress){animateLiveVehicle(pointAtProgress(activeLine,cumulative,progress),routeBearing(progress),progress);}
fix(0.1);advance(1000);fix(0.9);
for(let i=0;i<60;i++){advance(16);const p=displayedVehicle;
  assert.ok(Math.abs(p.longitude-114.2)<1e-9 || Math.abs(p.latitude-22.3005)<1e-9,'arrow cut across bend');
  assert.ok(Number.isFinite(p.bearing));
}
advance(2000);assert.ok(Math.abs(displayedVehicle.progress-.9)<1e-9);
assert.ok(Math.abs(displayedVehicle.bearing-90)<1,'arrow should point along eastbound road');
assert.ok(Math.abs(camera-90)<1,'camera settles independently');
console.log('PASS bend-following, local heading, camera settling');
// Interrupted animation continues from the displayed route position.
fix(.4);advance(100);const before=displayedVehicle.progress;fix(.6);advance(16);
assert.ok(Math.abs(displayedVehicle.progress-before)<.03);advance(2000);
console.log('PASS interrupted updates');
const raw={latitude:22.302,longitude:114.202};
animateLiveVehicle(raw,180);advance(2000);
assert.equal(displayedVehicle.latitude,raw.latitude);assert.equal(displayedVehicle.line,null);
assert.equal(displayedVehicle.bearing,180);
console.log('PASS off-route GPS stays off route');
advance(6000);fix(.2);advance(16);assert.equal(displayedVehicle.progress,.2);
const oldLine=activeLine;activeLine=oldLine.map(p=>({...p}));fix(.8);advance(16);
assert.equal(displayedVehicle.line,activeLine);assert.equal(displayedVehicle.progress,.8);
console.log('PASS GPS reacquisition and replacement route do not animate false journeys');
// Reproduce a live car covering ~7 metres between one-second GPS fixes.
advance(1000);
const junctionProgress=.9;
const approachProgress=junctionProgress-7/cumulative.at(-1);
animateLiveVehicle(pointAtProgress(activeLine,cumulative,approachProgress),90,approachProgress,true);
advance(1000);
animateLiveVehicle(pointAtProgress(activeLine,cumulative,junctionProgress),90,junctionProgress,true);
assert.equal(displayedVehicle.progress,junctionProgress,'live junction fix must apply before the next animation frame');
advance(16);
assert.equal(displayedVehicle.progress,junctionProgress,'old animation must not pull the marker back');
// Small final corrections must reach the marker when stopping at a junction.
const stoppedProgress=junctionProgress+3/cumulative.at(-1);
animateLiveVehicle(pointAtProgress(activeLine,cumulative,stoppedProgress),90,stoppedProgress,true);
assert.equal(displayedVehicle.progress,stoppedProgress);
animateLiveVehicle(raw,180,null,true);
assert.equal(displayedVehicle.latitude,raw.latitude);
assert.equal(displayedVehicle.longitude,raw.longitude);
assert.equal(displayedVehicle.line,null);
console.log('PASS live junction fixes, stopping corrections, and off-route fixes apply immediately');
`, context);

// Replay/Brief must face the current road on long routes, not a distant bend.
const replayContext = vm.createContext({ assert, console });
vm.runInContext(`
${geometry}
${extract('routeBearing')}
let activeLine=[{latitude:22.3,longitude:114.2},{latitude:22.3005,longitude:114.2},{latitude:22.3005,longitude:114.3}];
let cumulative=buildCumulativeDistances(activeLine),rawLine=[],rawCumulative=[];
let markerPoint,markerBearing,cameraPoint,cameraBearing;
let replayMotionState=null, playbackRate=1, now=0;
const performance={now:()=>now};
const vehicleMarker={setLngLat(p){markerPoint=p;return this},setRotation(b){markerBearing=b;return this}};
const map={getSource(){return {setData(){}}}};
function emptyPointFeature(){return {}}
function lineFeature(){return {}}
function followVehicle(p,b){cameraPoint=p;cameraBearing=b}
${extract('updateCamera')}
const progress=20/cumulative.at(-1);
updateCamera(progress,false);
assert.ok(Math.abs(markerBearing)<1,'Replay must face north before the eastbound bend');
assert.equal(cameraBearing,markerBearing);
assert.ok(Math.abs(markerPoint[0]-114.2)<1e-9,'Replay remains on the road');
now=2000;updateCamera(1,false);
assert.ok(Math.abs(markerBearing-90)<1,'Replay retains road heading at arrival');
console.log('PASS Replay/Brief local road heading on long routes and arrival');
// Steering follows a bend progressively; camera turns more gently than the marker.
now=3000;updateCamera(20/cumulative.at(-1),true);
now+=16;updateCamera(80/cumulative.at(-1),false);
assert.ok(markerBearing>0 && markerBearing<90,'steering must not jump straight to east');
assert.ok(cameraBearing>=0 && cameraBearing<markerBearing,'camera turns independently');
for(let i=0;i<60;i++){now+=16;updateCamera(80/cumulative.at(-1),false)}
assert.ok(Math.abs(markerBearing-90)<1,'steering settles along the road');
assert.ok(Math.abs(markerPoint[1]-22.3005)<1e-9,'steering does not move the marker off route');
playbackRate=10;now+=16;updateCamera(0,true);
now+=16;updateCamera(80/cumulative.at(-1),false);
assert.ok(markerBearing>60,'Brief steering keeps up with accelerated playback');
console.log('PASS gradual steering, separate camera smoothing, route alignment and Brief speed');
`,replayContext);
