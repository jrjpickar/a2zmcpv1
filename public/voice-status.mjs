// Call route status. Pure: events in, state out. No timers, so nothing shows progress that has not happened.
// Host names, worker names and raw errors never reach the page. Only the fixed words below do.
export const ROUTE_TEXT = Object.freeze({
  primary: 'Primary available',
  backup: 'Backup active',
  reconnecting: 'Reconnecting',
  unavailable: 'Voice temporarily unavailable',
});

// Only these codes are voice failures. Anything else (already_handled, approval_changed) must not move the route.
export const VOICE_CODES = Object.freeze(['DENIED', 'UNAVAILABLE', 'TIMEOUT', 'DELIVERY_UNKNOWN', 'speech_unavailable']);

export const initialRoute = () => ({ route: 'primary', role: '', switches: 0, code: '', at: null, before: undefined });

// Events:
//   served {role, at}      a worker answered for real, so it is the current route
//   health {role, ok, at}  a health check; counts only when ok
//   lost                   the line dropped; the route before the drop is remembered
//   resumed                the call really came back: the route goes back to what it was before the drop
//   gaveUp                 retries ran out: the call is not coming back by itself
//   ended                  the call ended: the line goes quiet
//   failure {code}         a voice failure. DENIED means voice was refused for isolation: no other route is tried.
// Back to primary needs a served or health result, or a resume; a reconnect alone is not proof.
export function reduceRoute(state, event) {
  const { type, role, ok, code, at } = event;
  if (type === 'failure' && code === 'DENIED') return { ...state, route: 'unavailable', code, lost: false };
  if (type === 'failure') {
    if (!VOICE_CODES.includes(code)) return state;
    return { ...state, code, route: state.route === 'reconnecting' ? 'unavailable' : state.route };
  }
  if (type === 'lost') return { ...state, before: state.route === 'reconnecting' ? state.before : state.route, route: 'reconnecting', lost: true };
  // A resume after retries ran out also goes back, but never after DENIED (lost is cleared there).
  if (type === 'resumed') return state.lost && (state.route === 'reconnecting' || state.route === 'unavailable') ? { ...state, route: state.before || 'primary', before: undefined, lost: false } : state;
  if (type === 'gaveUp') return state.route === 'reconnecting' ? { ...state, route: 'unavailable' } : state;
  if (type === 'ended') return initialRoute();
  if ((type === 'served' || (type === 'health' && ok)) && (role === 'primary' || role === 'backup')) {
    const switched = Boolean(state.role) && state.role !== role;
    return { ...state, route: role, role, code: '', lost: false, switches: state.switches + (switched ? 1 : 0), at: switched ? at ?? state.at : state.at };
  }
  return state;
}

export const routeText = state => ROUTE_TEXT[state.route];
// Quiet when the primary voice is fine: the status line stays hidden.
export const routeQuiet = state => state.route === 'primary';
