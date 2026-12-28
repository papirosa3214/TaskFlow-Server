import {describe,it,expect} from 'vitest';
import {isOwnerLibraryPath} from '../src/lib/notebookOwnerCredential.js';
describe('owner notebook proxy scope',()=>{
 it('inject only for canonical library routes and notebook attachments',()=>{
  expect(isOwnerLibraryPath('/api/library/materials/a/original?x=1')).toBe(true);
  expect(isOwnerLibraryPath('/api/notebooks/a/library/b')).toBe(true);
  for(const p of ['/api/notebooks/a','/api/share/a','/api/library-evil','/api/research/jobs','/foo?path=/api/library/'])expect(isOwnerLibraryPath(p)).toBe(false);
 });
});
