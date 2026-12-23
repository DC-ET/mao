import { describe, expect, it } from 'vitest'
import { resolveVisibleNewTaskAgentId } from './new-task-agent'

const agents = [
  { id: 1, isDefault: true },
  { id: 2, isDefault: false },
]

describe('resolveVisibleNewTaskAgentId', () => {
  it('keeps a preferred agent that is still in the client list', () => {
    expect(resolveVisibleNewTaskAgentId('2', agents)).toBe('2')
  })

  it('falls back to the default agent when the preferred one is no longer visible', () => {
    expect(resolveVisibleNewTaskAgentId('99', agents)).toBe('1')
  })

  it('falls back to the first agent when there is no default', () => {
    expect(resolveVisibleNewTaskAgentId('99', [{ id: 8 }, { id: 9 }])).toBe('8')
  })
})
