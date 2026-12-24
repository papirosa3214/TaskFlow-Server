import {it,expect} from 'vitest';
import {writeFileSync} from 'node:fs';
import entries from '../src/lib/openui/gallery.json' with {type:'json'};
import {compileNativeOpenUI} from '../src/lib/openUINative.js';
import {nativeCatalog,nativeLibraryNames} from '../src/lib/openUICatalog.js';
it('compiles one ready native gallery snapshot for every catalog entry',()=>{
 const results=entries.map(e=>{const r=compileNativeOpenUI(e.library,e.program);return {...e,widget:r.widget,errors:r.errors};});
 writeFileSync('/tmp/taskflow-openui-gallery-results.json',JSON.stringify(results));
 expect(results.filter(x=>x.errors.length).map(x=>[x.id,x.errors])).toEqual([]);
 for(const library of nativeLibraryNames)expect(entries.filter(x=>x.library===library).map(x=>x.component).sort()).toEqual(Object.keys(nativeCatalog(library).components).sort());
});
