import { describe, expect, it } from 'vitest'
import { pickedHere } from '../pages/Files'
import type { Entry } from '../api'

const entry = (path: string, isDir: boolean): Entry => ({
  name: path.slice(path.lastIndexOf('/') + 1),
  path,
  isDir,
  size: 0,
  modTime: '',
})

describe('pickedHere', () => {
  const here = 'Cloud/WEB/Show (2023) [JapGerDub]'

  it('keeps the folder in view when it is picked from "this folder"', () => {
    const self = entry(`/${here}`, true)
    expect(pickedHere(self, here)).toBe(self)
  })

  it('keeps a row of the folder in view', () => {
    const row = entry(`/${here}/Show E01.mkv`, false)
    expect(pickedHere(row, here)).toBe(row)
  })

  it('drops a pick once back or forward shows another folder', () => {
    expect(pickedHere(entry(`/${here}/Show E01.mkv`, false), 'Cloud/WEB')).toBeNull()
    expect(pickedHere(entry(`/${here}`, true), 'Cloud/WEB/Other')).toBeNull()
  })

  it('does not take a file for the folder of the same name', () => {
    expect(pickedHere(entry('/Cloud/WEB/Show', false), 'Cloud/WEB/Show')).toBeNull()
  })

  it('works at the root', () => {
    const top = entry('/Cloud', true)
    expect(pickedHere(top, '')).toBe(top)
    expect(pickedHere(null, '')).toBeNull()
  })
})
