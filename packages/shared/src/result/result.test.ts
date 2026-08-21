import { describe, expect, it } from 'vitest';

import { ValidationError } from '../errors/errors.js';
import {
  all,
  andThen,
  err,
  fromPromise,
  fromThrowable,
  isErr,
  isOk,
  map,
  mapErr,
  ok,
  partition,
  unwrapOr,
  unwrapOrElse,
} from './result.js';

describe('Result construction and narrowing', () => {
  it('narrows a success', () => {
    const result = ok(42);
    expect(isOk(result)).toBe(true);
    expect(isErr(result)).toBe(false);
    if (isOk(result)) expect(result.value).toBe(42);
  });

  it('narrows a failure', () => {
    const result = err(new ValidationError('nope'));
    expect(isErr(result)).toBe(true);
    if (isErr(result)) expect(result.error.message).toBe('nope');
  });
});

describe('Result transformation', () => {
  it('maps a success', () => {
    expect(map(ok(2), (n) => n * 3)).toEqual(ok(6));
  });

  it('leaves a failure untouched when mapping', () => {
    const failure = err('boom');
    expect(map(failure, (n: number) => n * 3)).toBe(failure);
  });

  it('maps a failure', () => {
    const result = mapErr(err('raw'), (e) => `wrapped: ${e}`);
    expect(isErr(result) && result.error).toBe('wrapped: raw');
  });

  it('leaves a success untouched when mapping the error', () => {
    const success = ok(1);
    expect(mapErr(success, () => 'unused')).toBe(success);
  });

  it('chains successful operations', () => {
    const result = andThen(ok(4), (n) => ok(n + 1));
    expect(result).toEqual(ok(5));
  });

  it('short-circuits a chain on the first failure', () => {
    let called = false;
    const result = andThen(err<string>('early'), () => {
      called = true;
      return ok('never');
    });

    expect(isErr(result)).toBe(true);
    expect(called).toBe(false);
  });
});

describe('Result unwrapping', () => {
  it('returns the value on success', () => {
    expect(unwrapOr(ok('yes'), 'fallback')).toBe('yes');
  });

  it('returns the fallback on failure', () => {
    expect(unwrapOr(err('boom'), 'fallback')).toBe('fallback');
  });

  it('computes a fallback from the error', () => {
    expect(unwrapOrElse(err('boom'), (e) => `recovered from ${e}`)).toBe('recovered from boom');
  });
});

describe('Result collection', () => {
  it('collects all successes', () => {
    const result = all([ok(1), ok(2), ok(3)]);
    expect(isOk(result) && result.value).toEqual([1, 2, 3]);
  });

  it('fails fast on the first failure', () => {
    const result = all([ok(1), err('first'), err('second')]);
    expect(isErr(result) && result.error).toBe('first');
  });

  it('collects an empty list as an empty success', () => {
    const result = all<number, string>([]);
    expect(isOk(result) && result.value).toEqual([]);
  });

  it('partitions successes from failures without discarding either', () => {
    const { values, errors } = partition([ok(1), err('a'), ok(2), err('b')]);
    expect(values).toEqual([1, 2]);
    expect(errors).toEqual(['a', 'b']);
  });
});

describe('Result interop with throwing code', () => {
  it('converts a resolved promise into a success', async () => {
    const result = await fromPromise(Promise.resolve('value'), () => 'unused');
    expect(isOk(result) && result.value).toBe('value');
  });

  it('converts a rejected promise into a typed failure', async () => {
    const result = await fromPromise(
      Promise.reject(new Error('sdk exploded')),
      (cause) => new ValidationError('mapped at the boundary', { cause }),
    );

    expect(isErr(result)).toBe(true);
    expect(isErr(result) && result.error.message).toBe('mapped at the boundary');
    expect(isErr(result) && result.error.cause).toBeInstanceOf(Error);
  });

  it('converts a thrown synchronous error into a failure', () => {
    const result = fromThrowable(
      () => JSON.parse('{ not json') as unknown,
      (cause) => new ValidationError('bad json', { cause }),
    );

    expect(isErr(result)).toBe(true);
  });

  it('returns a success when nothing throws', () => {
    const result = fromThrowable(
      () => JSON.parse('{"a":1}') as unknown,
      () => 'unused',
    );
    expect(isOk(result) && result.value).toEqual({ a: 1 });
  });
});
