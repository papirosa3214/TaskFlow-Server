type ActionLabel = { text:string; specificity:number };
const labels:Record<string,string> = {
  read:"Читает файл", edit:"Правит файл", write:"Записывает файл",
  delete:"Удаляет файл", move:"Перемещает файл", search:"Ищет совпадения",
  fetch:"Получает данные", think:"Продумывает следующий шаг", switch_mode:"Меняет режим работы",
  execute:"Запускает команду", other:"Работает с инструментом",
};
const rules:ReadonlyArray<readonly [RegExp,string]> = [
  [/^(?:git)(?:\s+--no-pager)?\s+status\b/i,"Проверяет состояние репозитория"],
  [/^(?:git)(?:\s+--no-pager)?\s+(?:diff|show)\b/i,"Смотрит изменения в репозитории"],
  [/^(?:git)(?:\s+--no-pager)?\s+log\b/i,"Смотрит историю изменений"],
  [/^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test\b|^(?:pytest|vitest|jest|swift test|go test|cargo test)\b/i,"Запускает тесты"],
  [/^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?build\b|^(?:swift build|go build|cargo build|xcodebuild)\b/i,"Собирает проект"],
  [/^(?:rg|grep|find|fd)\b/i,"Ищет файлы или совпадения"],
  [/^(?:ls|tree|pwd)\b/i,"Смотрит содержимое папки"],
  [/^(?:cat|head|tail)\b/i,"Читает содержимое файла"],
];
/** Map bounded structural input to a finite set of captions. Never emit the
 * command, file paths, URLs, arguments, or an arbitrary model/tool title. */
export function externalCommandLabel(args:unknown,title?:unknown):string|undefined {
  const values=args&&typeof args==="object"?args as Record<string,unknown>:{};
  const command=typeof values.command==="string"?values.command:typeof values.cmd==="string"?values.cmd:
    typeof title==="string"?/^(?:bash|terminal|execute|shell|command)\s*[:：]\s*(.+)$/iu.exec(title)?.[1]:undefined;
  const line=command?.slice(0,512).trim();
  if(!line)return undefined;
  return rules.find(([pattern])=>pattern.test(line))?.[1];
}
export function piActionLabel(kind:unknown,title:unknown,args:unknown):ActionLabel {
  const k=typeof kind==="string"?kind:"";
  const first=typeof title==="string"?/^([a-z_]+)(?:$|\s|:)/iu.exec(title)?.[1]?.toLowerCase():"";
  const known=first && Object.hasOwn(labels,first) ? first : first==="bash"||first==="shell" ? "execute" : undefined;
  // A generic ACP category must not hide an identifiable tool title.
  const key=k && k!=="other" && Object.hasOwn(labels,k)?k:known??"other";
  if(key==="execute"||key==="other"){
    const detail=externalCommandLabel(args,title);
    if(detail)return {text:detail,specificity:2};
  }
  return {text:labels[key],specificity:key==="other"?0:1};
}
