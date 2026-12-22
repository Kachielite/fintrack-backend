import 'reflect-metadata';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import BudgetService from '../src/modules/budget/budget.service';
import { IBudget } from '../src/modules/budget/budget.interface';

function makeBudget(overrides: Partial<IBudget> = {}): IBudget {
  return {
    id: 1,
    userId: 1,
    category: 'groceries',
    limitAmount: 100,
    currency: 'USD',
    periodType: 'monthly',
    isActive: true,
    isSuggestedByAi: true,
    suppressedSuggestionsUntil: null,
    habitDescription: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

const spend = (category: string, refAmount: number) => ({
  category,
  amount: -refAmount,
  refAmount,
  transactionDate: new Date(),
});

function setup(budgets: IBudget[], txns: ReturnType<typeof spend>[], aiBudgets: unknown[] = []) {
  const created: IBudget[] = [];
  const budgetRepo = {
    async findAllActive() { return budgets; },
    async create(data: Partial<IBudget>) {
      const b = makeBudget({ ...data, id: 100 + created.length });
      created.push(b);
      return b;
    },
  };
  const txnRepo = { async findForSummary() { return txns; } };
  const userRepo = { async findById() { return { id: 1, refCurrency: 'USD', planTier: 'free' }; } };
  const service = new BudgetService(
    budgetRepo as any, txnRepo as any, userRepo as any, {} as any,
    { log: async () => null } as any, {} as any,
  );
  (service as any).openai = {
    chat: { completions: { create: async () => ({ choices: [{ message: { content: JSON.stringify({ budgets: aiBudgets }) } }] }) } },
  };
  return { service, created };
}

// The app decodes every number as a number: NaN or Infinity go out as null and break the whole list.
function assertAllNumbersFinite(value: unknown) {
  const json = JSON.parse(JSON.stringify(value));
  const walk = (v: unknown, path: string) => {
    if (v === null) assert.fail(`${path} is null in the JSON sent to the app`);
    if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}[${i}]`));
    else if (typeof v === 'object') for (const [k, x] of Object.entries(v as object)) walk(x, `${path}.${k}`);
  };
  for (const b of json) for (const k of ['limit_amount', 'spent', 'remaining', 'percentage']) walk(b[k], k);
}

describe('budgets with a zero limit', () => {
  test('listing a budget whose limit is 0 sends real numbers, not null', async () => {
    const { service } = setup([makeBudget({ limitAmount: 0 })], []);
    assertAllNumbersFinite(await service.listBudgets(1));
  });

  test('listing a budget whose limit is 0 with spending sends real numbers and is over', async () => {
    const { service } = setup([makeBudget({ limitAmount: 0 })], [spend('groceries', 20)]);
    const list = await service.listBudgets(1);
    assertAllNumbersFinite(list);
    assert.equal(list[0].status, 'over');
  });

  test('auto-generate never saves a limit of 0 or less', async () => {
    const { service, created } = setup([], [spend('groceries', 20), spend('transport', 5), spend('dining', 3)], [
      { category: 'groceries', suggested_limit: 20, habit_description: 'x' },
      { category: 'transport', suggested_limit: 0, habit_description: 'x' },
      { category: 'dining', suggested_limit: -5, habit_description: 'x' },
    ]);
    const result = await service.autoGenerateBudgets(1);
    assert.deepEqual(created.map((b) => b.category), ['groceries']);
    assertAllNumbersFinite(result.created);
  });

  test('auto-generate ignores a limit that is not a number', async () => {
    const { service, created } = setup([], [spend('groceries', 20)], [
      { category: 'groceries', suggested_limit: 'lots', habit_description: 'x' },
    ]);
    await service.autoGenerateBudgets(1);
    assert.equal(created.length, 0);
  });
});
