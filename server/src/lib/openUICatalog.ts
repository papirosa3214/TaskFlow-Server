// Catalogs exported from the pinned official sources; see openui/NOTICE.md.
import intelligent from './openui/intelligent.json' with {type:'json'};
import dashboard from './openui/dashboard.json' with {type:'json'};
import appless from './openui/appless.json' with {type:'json'};
import f1 from './openui/f1.json' with {type:'json'};
import trip from './openui/trip.json' with {type:'json'};
import trip_chat from './openui/trip-chat.json' with {type:'json'};
import hntimes from './openui/hntimes.json' with {type:'json'};
import type {LibraryJSONSchema} from '@openuidev/lang-core';
import {colorFunctions} from './openui/colors.js';
import {dataFunctions} from './openui/data.js';
import {dateFunctions} from './openui/dates.js';
import {listFunctions} from './openui/lists.js';
import {numberFunctions} from './openui/numbers.js';
import {textFunctions} from './openui/text.js';
export const nativeLibraryNames=['intelligent','dashboard','appless','f1','trip','trip-chat','hntimes'] as const;
export type NativeLibrary=typeof nativeLibraryNames[number];
export interface NativeCatalog {root:string;components:Record<string,{signature:string;description:string}>;schema:LibraryJSONSchema;functions?:Record<string,unknown>}
const catalogs:Record<string,NativeCatalog>={intelligent,dashboard,appless,f1,trip,'trip-chat':trip_chat,hntimes} as unknown as Record<string,NativeCatalog>;
export function nativeCatalog(name:string):NativeCatalog {
 if(!nativeLibraryNames.includes(name as NativeLibrary))throw Error('Неизвестная библиотека OpenUI');
 return catalogs[name];
}
const functions=[...colorFunctions,...dataFunctions,...dateFunctions,...listFunctions,...numberFunctions,...textFunctions];
export const nativeFunctions:NonNullable<import('@openuidev/lang-core').EvaluationContext['functions']>=Object.fromEntries(functions.map(f=>[f.name,{...intelligent.schema.functions[f.name as keyof typeof intelligent.schema.functions],fn:f.fn}])) as any;
