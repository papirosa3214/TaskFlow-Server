/** Завести набор AgentMemory «Артефакты чата» и включить его в разделе.
 * Run from server/: node --import tsx scripts/ensure-chat-artifacts-dataset.ts
 * Идемпотентно: повторный запуск не создаёт второй набор.
 * Наборы/разделы — метаданные TaskFlow (lib/agentMemoryKnowledge, lib/knowledgeRegistry).
 */
import { createKnowledgeDataset, knowledgeDatasets } from '../src/lib/agentMemoryKnowledge.js';
import { agentMemorySave, agentMemoryRequest } from '../src/lib/agentMemoryClient.js';
import { listSections, datasetRegistryRow, ensureDatasetRows, patchDataset, enabledDatasetIds } from '../src/lib/knowledgeRegistry.js';

const SECTION_TITLE = 'Артефакты чата';
const DATASET_TITLE = 'Артефакты чата';

const section = listSections().find((s) => s.title === SECTION_TITLE);
if (!section) throw new Error(`Раздел «${SECTION_TITLE}» не найден`);

let dataset = knowledgeDatasets().find((d) => d.name === DATASET_TITLE);
if (!dataset) dataset = createKnowledgeDataset(DATASET_TITLE);
// Обычно строки реестра заводит маршрут API при чтении списка; в скрипте — сами.
ensureDatasetRows([dataset.id]);
if (!datasetRegistryRow(dataset.id)) throw new Error('Датасет не попал в реестр');
patchDataset(dataset.id, { enabled: true, section_id: section.id, title: DATASET_TITLE });

// Живая проверка: набор реально принимает документ (запись → удаление).
const memoryId = await agentMemorySave(
  'Проверка набора «Артефакты чата»: служебная запись, удаляется сразу.',
  `taskflow:knowledge:${dataset.id}`,
  'taskflow:knowledge:probe',
  'fact',
);
await agentMemoryRequest('/forget', { memoryId });

const row = datasetRegistryRow(dataset.id);
console.log(JSON.stringify({
  dataset_id: dataset.id,
  section: section.title,
  section_id: row?.section_id,
  enabled: row?.enabled,
  enabled_datasets: enabledDatasetIds(),
  probe_written_and_removed: true,
}));
