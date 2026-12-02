import 'reflect-metadata'

import { HeavyProcessingProcessor } from '../../apps/worker/src/processors/heavy-processing.processor'

// Builds the processor of the heavy queue from doubles named by the class Nest would inject, so that reordering or adding a parameter of
// its constructor does not hand a double to another one. A parameter nobody named gets an empty object; a name the constructor does not
// take is an error, so that a renamed class is noticed.
export function heavyProcessor(doubles: Record<string, unknown>): HeavyProcessingProcessor {
  const types = Reflect.getMetadata('design:paramtypes', HeavyProcessingProcessor) as Array<{
    name: string
  }>
  const names = types.map(type => type.name)
  const unknown = Object.keys(doubles).filter(name => !names.includes(name))
  if (unknown.length > 0) {
    throw new Error(`the constructor of the heavy processor takes no ${unknown.join(', ')}`)
  }
  const Processor = HeavyProcessingProcessor as unknown as new (
    ...args: unknown[]
  ) => HeavyProcessingProcessor
  return new Processor(...names.map(name => doubles[name] ?? {}))
}
