import { describe as nodeDescribe, test as nodeTest } from 'node:test'
import { inspect } from 'node:util'

export const test = nodeTest

export const describe = Object.assign(
  (name, fn) => nodeDescribe(name, fn),
  {
    serial: (name, fn) => nodeDescribe(name, { concurrency: 1 }, fn),
  },
)

function isPlainObjectOrArray(val) {
  if (val === null || typeof val !== 'object') return false
  if (Array.isArray(val)) return true
  const proto = Object.getPrototypeOf(val)
  return proto === Object.prototype || proto === null
}

function deepEqual(a, b, seen = new Map()) {
  if (Object.is(a, b)) return true
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false

  if (a instanceof Date && b instanceof Date) return Object.is(a.getTime(), b.getTime())
  if (a instanceof RegExp && b instanceof RegExp) return a.source === b.source && a.flags === b.flags

  if (ArrayBuffer.isView(a) && ArrayBuffer.isView(b)) {
    if (a.constructor !== b.constructor || a.byteLength !== b.byteLength) return false
    const ua = new Uint8Array(a.buffer, a.byteOffset, a.byteLength)
    const ub = new Uint8Array(b.buffer, b.byteOffset, b.byteLength)
    for (let i = 0; i < ua.length; i++) if (ua[i] !== ub[i]) return false
    return true
  }

  if (a instanceof Set && b instanceof Set) {
    if (a.size !== b.size) return false
    for (const item of a) {
      let matched = false
      for (const candidate of b) {
        if (deepEqual(item, candidate, seen)) { matched = true; break }
      }
      if (!matched) return false
    }
    return true
  }

  if (a instanceof Map && b instanceof Map) {
    if (a.size !== b.size) return false
    for (const [k, v] of a) {
      if (!b.has(k) || !deepEqual(v, b.get(k), seen)) return false
    }
    return true
  }

  if (Array.isArray(a) !== Array.isArray(b)) return false

  if (seen.get(a) === b) return true
  seen.set(a, b)

  if (Array.isArray(a)) {
    if (a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i], seen)) return false
    }
    return true
  }

  if (!isPlainObjectOrArray(a) && !isPlainObjectOrArray(b) && a.constructor !== b.constructor) {
    return false
  }

  // Match Jest/Vitest/Bun toEqual semantics where { a: 1, b: undefined } equals { a: 1 }
  const keysA = Reflect.ownKeys(a).filter((k) => Object.prototype.propertyIsEnumerable.call(a, k) && a[k] !== undefined)
  const keysB = Reflect.ownKeys(b).filter((k) => Object.prototype.propertyIsEnumerable.call(b, k) && b[k] !== undefined)
  if (keysA.length !== keysB.length) return false
  for (const key of keysA) {
    if (!deepEqual(a[key], b[key], seen)) return false
  }
  return true
}

function matchesSubset(actual, subset) {
  if (Object.is(actual, subset)) return true
  if (subset === null || typeof subset !== 'object') return false
  if (actual === null || typeof actual !== 'object') return false

  if (subset instanceof RegExp) {
    return actual instanceof RegExp
      ? actual.source === subset.source && actual.flags === subset.flags
      : subset.test(String(actual))
  }
  if (subset instanceof Date) {
    return actual instanceof Date && Object.is(actual.getTime(), subset.getTime())
  }
  if (Array.isArray(subset)) {
    if (!Array.isArray(actual) || actual.length !== subset.length) return false
    for (let i = 0; i < subset.length; i++) {
      if (!matchesSubset(actual[i], subset[i])) return false
    }
    return true
  }

  for (const key of Reflect.ownKeys(subset)) {
    if (!Object.prototype.propertyIsEnumerable.call(subset, key)) continue
    if (!(key in actual)) return false
    if (!matchesSubset(actual[key], subset[key])) return false
  }
  return true
}

function errorMatches(err, expected) {
  if (expected === undefined) return true
  const msg = err instanceof Error ? err.message : String(err)
  if (typeof expected === 'string') return msg.includes(expected)
  if (expected instanceof RegExp) return expected.test(msg)
  if (typeof expected === 'function') {
    if (err instanceof expected) return true
  }
  return false
}

function fmt(val) {
  return inspect(val, { depth: 5, maxStringLength: 300 })
}

function createMatchers(actual, negated = false, customMessage = '') {
  const prefix = customMessage ? `${customMessage}: ` : ''
  const check = (pass, posMsg, negMsg) => {
    const ok = negated ? !pass : pass
    if (!ok) {
      throw new Error(prefix + (negated ? negMsg() : posMsg()))
    }
  }

  return {
    toBe(expected) {
      check(
        Object.is(actual, expected),
        () => `Expected ${fmt(actual)} to be ${fmt(expected)}`,
        () => `Expected ${fmt(actual)} not to be ${fmt(expected)}`,
      )
    },
    toEqual(expected) {
      check(
        deepEqual(actual, expected),
        () => `Expected ${fmt(actual)} to equal ${fmt(expected)}`,
        () => `Expected ${fmt(actual)} not to equal ${fmt(expected)}`,
      )
    },
    toMatchObject(expected) {
      check(
        matchesSubset(actual, expected),
        () => `Expected ${fmt(actual)} to match object ${fmt(expected)}`,
        () => `Expected ${fmt(actual)} not to match object ${fmt(expected)}`,
      )
    },
    toContain(expected) {
      let pass = false
      if (typeof actual === 'string') {
        pass = actual.includes(String(expected))
      } else if (actual && typeof actual[Symbol.iterator] === 'function') {
        for (const item of actual) {
          if (deepEqual(item, expected)) { pass = true; break }
        }
      }
      check(
        pass,
        () => `Expected ${fmt(actual)} to contain ${fmt(expected)}`,
        () => `Expected ${fmt(actual)} not to contain ${fmt(expected)}`,
      )
    },
    toHaveLength(expected) {
      const len = actual != null ? actual.length : undefined
      check(
        len === expected,
        () => `Expected length ${expected}, got ${fmt(len)}`,
        () => `Expected length not to be ${expected}`,
      )
    },
    toMatch(expected) {
      const str = String(actual)
      const pass = typeof expected === 'string' ? str.includes(expected) : expected.test(str)
      check(
        pass,
        () => `Expected ${fmt(actual)} to match ${fmt(expected)}`,
        () => `Expected ${fmt(actual)} not to match ${fmt(expected)}`,
      )
    },
    toStartWith(expected) {
      const pass = typeof actual === 'string' && actual.startsWith(expected)
      check(
        pass,
        () => `Expected ${fmt(actual)} to start with ${fmt(expected)}`,
        () => `Expected ${fmt(actual)} not to start with ${fmt(expected)}`,
      )
    },
    toBeNull() {
      check(
        actual === null,
        () => `Expected ${fmt(actual)} to be null`,
        () => `Expected value not to be null`,
      )
    },
    toBeUndefined() {
      check(
        actual === undefined,
        () => `Expected ${fmt(actual)} to be undefined`,
        () => `Expected value not to be undefined`,
      )
    },
    toBeTruthy() {
      check(
        Boolean(actual),
        () => `Expected ${fmt(actual)} to be truthy`,
        () => `Expected ${fmt(actual)} not to be truthy`,
      )
    },
    toBeFalsy() {
      check(
        !actual,
        () => `Expected ${fmt(actual)} to be falsy`,
        () => `Expected ${fmt(actual)} not to be falsy`,
      )
    },
    toBeGreaterThan(expected) {
      check(
        actual > expected,
        () => `Expected ${fmt(actual)} > ${fmt(expected)}`,
        () => `Expected ${fmt(actual)} not > ${fmt(expected)}`,
      )
    },
    toBeGreaterThanOrEqual(expected) {
      check(
        actual >= expected,
        () => `Expected ${fmt(actual)} >= ${fmt(expected)}`,
        () => `Expected ${fmt(actual)} not >= ${fmt(expected)}`,
      )
    },
    toBeLessThan(expected) {
      check(
        actual < expected,
        () => `Expected ${fmt(actual)} < ${fmt(expected)}`,
        () => `Expected ${fmt(actual)} not < ${fmt(expected)}`,
      )
    },
    toBeLessThanOrEqual(expected) {
      check(
        actual <= expected,
        () => `Expected ${fmt(actual)} <= ${fmt(expected)}`,
        () => `Expected ${fmt(actual)} not <= ${fmt(expected)}`,
      )
    },
    toThrow(expected) {
      if (typeof actual !== 'function') {
        throw new Error(`${prefix}toThrow expects a function, received ${typeof actual}`)
      }
      let threw = false
      let caught
      try {
        actual()
      } catch (err) {
        threw = true
        caught = err
      }
      const pass = threw && errorMatches(caught, expected)
      check(
        pass,
        () => threw
          ? `Expected thrown error ${fmt(caught)} to match ${fmt(expected)}`
          : `Expected function to throw`,
        () => `Expected function not to throw${expected !== undefined ? ` ${fmt(expected)}` : ''}, but threw ${fmt(caught)}`,
      )
    },
  }
}

function createAsyncRejectsMatchers(promise, negated = false, customMessage = '') {
  const prefix = customMessage ? `${customMessage}: ` : ''
  return {
    async toThrow(expected) {
      let threw = false
      let caught
      let resolvedValue
      try {
        resolvedValue = await promise
      } catch (err) {
        threw = true
        caught = err
      }
      if (!negated) {
        if (!threw) {
          throw new Error(`${prefix}Expected promise to reject, but it resolved with ${fmt(resolvedValue)}`)
        }
        if (!errorMatches(caught, expected)) {
          throw new Error(`${prefix}Expected rejection ${fmt(caught)} to match ${fmt(expected)}`)
        }
      } else if (threw && errorMatches(caught, expected)) {
        throw new Error(`${prefix}Expected promise not to reject with ${fmt(expected)}, but got ${fmt(caught)}`)
      }
    },
  }
}

export function expect(actual, customMessage = '') {
  const base = createMatchers(actual, false, customMessage)
  return Object.assign(base, {
    not: Object.assign(createMatchers(actual, true, customMessage), {
      rejects: createAsyncRejectsMatchers(actual, true, customMessage),
    }),
    rejects: Object.assign(createAsyncRejectsMatchers(actual, false, customMessage), {
      not: createAsyncRejectsMatchers(actual, true, customMessage),
    }),
  })
}
