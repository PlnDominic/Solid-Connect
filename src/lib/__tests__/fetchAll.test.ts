import { fetchAll, fetchByIds } from '../fetchAll';

test('reads past the 1,000 row limit', async () => {
  const all = Array.from({ length: 2300 }, (_, i) => i);
  const { data } = await fetchAll<number>((from, to) => Promise.resolve({ data: all.slice(from, to + 1), error: null }));
  expect(data).toEqual(all);
});

test('splits a long id list and drops repeats', async () => {
  const groups: number[] = [];
  const ids = Array.from({ length: 450 }, (_, i) => `id${i}`);
  const { data } = await fetchByIds<string>([...ids, 'id0'], (group) => {
    groups.push(group.length);
    return Promise.resolve({ data: group, error: null });
  });
  expect(groups).toEqual([200, 200, 50]);
  expect(data).toEqual(ids);
});
