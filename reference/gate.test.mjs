import {gate} from './gate.js'
import assert from 'node:assert/strict'
let count=0
function check(s,e,result){assert.equal(gate(s,e),result);count++}
check('locked','unlock','checking')
check('checking','single','open')
check('open','single','open')
check('locked','single','locked')
for(const s of ['locked','checking','open'])
 for(const event of ['lost','multiple','background','capture','stale','error','unknown'])check(s,event,'locked')
console.log(count,'checks passed')
