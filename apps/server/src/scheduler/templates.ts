/**
 * Fixed scheduler templates. The control-plane slice deliberately ships one
 * validated 46-layer placeholder (three contiguous 15/16/15-layer stages)
 * instead of expanding arbitrary layer partitions.
 */

export interface TemplateStage {
  stageIndex: number;
  firstLayer: number;
  lastLayer: number;
}

export interface Template {
  readonly stages: readonly TemplateStage[];
}

function freezeTemplate(stages: TemplateStage[]): Template {
  return Object.freeze({
    stages: Object.freeze(stages.map((stage) => Object.freeze({ ...stage }))),
  });
}

export const STAGE_TEMPLATES: readonly Template[] = Object.freeze([
  freezeTemplate([
    { stageIndex: 0, firstLayer: 0, lastLayer: 14 },
    { stageIndex: 1, firstLayer: 15, lastLayer: 30 },
    { stageIndex: 2, firstLayer: 31, lastLayer: 45 },
  ]),
]);
