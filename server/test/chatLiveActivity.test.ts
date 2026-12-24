import { describe, it, expect } from 'vitest';
import { roomActivity } from '../src/runtime/chatLiveActivity.js';
const start='2026-11-16T09:39:00.000Z';
describe('Live Activity комнат ролей',()=>{
 const turn={turn_id:'t',user_id:'role-builder',started_at:start,items:[{kind:'text',text:'Проверю проблему.'},{kind:'thinking',text:'Секретные мысли',status:'running'}]};
 it('текст пояснения отделён от мыслей, совпадают иконка и название шага',()=>{
  const a=roomActivity('Название',[turn],{running:[],queued:[]},[]);
  expect(a).toMatchObject({working:true,explanation:'Проверю проблему.',actionTitle:'Размышления',actionSymbol:'brain',avatarSlug:'builder'});
 });
 it('считает видимый план и только работающих агентов',()=>{
  const a=roomActivity('Чат',[turn],{running:[{state:'working'},{state:'waiting'},{state:'done'}],queued:[{}]},[{items:[{},{},{}],status:'active',progress:{done:1,total:3}},{items:[{},{}],status:'active',progress:{done:0,total:2}}]);
  expect(a).toMatchObject({planDone:1,planTotal:3,agents:1,queued:1});
 });
 it('после завершения не держит геолокацию из-за очереди или ожидающего агента',()=>{
  expect(roomActivity('Чат',[],{running:[{state:'waiting'}],queued:[{}]},[]).working).toBe(false);
 });
 it('показывает реальный работающий инструмент и ограничивает размер пояснения',()=>{
  const a=roomActivity('Чат',[{...turn,items:[{kind:'text',text:'а'.repeat(5000)},{kind:'step',tool:'read',status:'running'}]}],{running:[],queued:[]},[]);
  expect(a.actionTitle).toBe('Чтение');expect(a.actionSymbol).toBe('doc.text');expect(a.explanation!.length).toBeLessThanOrEqual(280);
 });
});

describe('Подписи и значки шагов совпадают с чатом',()=>{
 it.each([['write','file.md','Запись','doc.badge.plus'],['read','/roles/builder/skills/testing/SKILL.md','Читает инструкцию навыка','book.closed'],['taskflow_use_skill',null,'Использует навык','book.closed'],['bash','npm test','Тесты','checkmark.seal'],['bash','git status','Git','arrow.triangle.branch']])('подпись и иконка %s совпадают с чатом', (name,detail,title,symbol)=>{
  const a=roomActivity('Чат',[{turn_id:'t',user_id:'role_builder',started_at:start,items:[{kind:'step',tool:name,detail,status:'running'}]}],{running:[],queued:[]},[]);
  expect(a.actionTitle).toBe(title);expect(a.actionSymbol).toBe(symbol);expect(a.avatarSlug).toBe('builder');
 });
});
