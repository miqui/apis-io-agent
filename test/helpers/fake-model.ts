import { Model, type BaseModelConfig, type Message, type ModelStreamEvent, type StreamOptions } from '@strands-agents/sdk';

/** One scripted model turn: plain text, or a tool call. */
export type ScriptedTurn = { text: string } | { toolUse: { name: string; input: Record<string, unknown> } };

/**
 * Minimal keyless Model for tests: replays scripted turns, one per `stream()` call
 * (the last turn repeats). Records every call's messages/options.
 */
export class FakeModel extends Model<BaseModelConfig> {
  readonly calls: { messages: Message[]; options: StreamOptions | undefined }[] = [];
  private config: BaseModelConfig = { modelId: 'fake-model' };
  private i = 0;

  constructor(private readonly turns: ScriptedTurn[]) {
    super();
  }

  updateConfig(modelConfig: BaseModelConfig): void {
    this.config = { ...this.config, ...modelConfig };
  }

  getConfig(): BaseModelConfig {
    return this.config;
  }

  async *stream(messages: Message[], options?: StreamOptions): AsyncIterable<ModelStreamEvent> {
    this.calls.push({ messages: [...messages], options });
    const turn = this.turns[Math.min(this.i++, this.turns.length - 1)];
    if (!turn) throw new Error('FakeModel has no scripted turns');
    yield { type: 'modelMessageStartEvent', role: 'assistant' };
    if ('text' in turn) {
      yield { type: 'modelContentBlockStartEvent' };
      yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text: turn.text } };
      yield { type: 'modelContentBlockStopEvent' };
      yield { type: 'modelMessageStopEvent', stopReason: 'endTurn' };
    } else {
      yield {
        type: 'modelContentBlockStartEvent',
        start: { type: 'toolUseStart', name: turn.toolUse.name, toolUseId: `tu-${this.i}` },
      };
      yield {
        type: 'modelContentBlockDeltaEvent',
        delta: { type: 'toolUseInputDelta', input: JSON.stringify(turn.toolUse.input) },
      };
      yield { type: 'modelContentBlockStopEvent' };
      yield { type: 'modelMessageStopEvent', stopReason: 'toolUse' };
    }
  }
}
