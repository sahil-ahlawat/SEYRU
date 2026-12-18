// Demonstration only. Production authorization must be enforced in native code.
export function gate(state, event) {
  if(event === 'unlock' && state === 'locked') return 'checking'
  if(event === 'single' && state === 'checking') return 'open'
  if(event === 'single' && state === 'open') return 'open'
  return 'locked'
}
