/**
 * File: test_conceptHighlights.test.js
 * Purpose: curator highlights (stars) in the concept editor — the real ConceptModule.
 * Rules: a star marks a concept as what the place does best; saved as {category: [concept]} with the same keys
 * as categories; absent when nothing was ever marked; re-running the AI keeps the stars.
 */

import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, test, expect, vi } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const conceptSrc = readFileSync(path.resolve(__dirname, '../scripts/modules/conceptModule.js'), 'utf8');

const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const Logger = { module: () => logger };
const SafetyUtils = { showNotification: vi.fn(), showLoading: vi.fn(), hideLoading: vi.fn() };

function makeModule(concepts = []) {
  // eslint-disable-next-line no-new-func
  const factory = new Function('window', 'document', 'Logger', 'SafetyUtils', `${conceptSrc}\nreturn ConceptModule;`);
  const ConceptModule = factory(window, document, Logger, SafetyUtils);
  document.body.innerHTML = '<section id="concepts-section"><div id="concepts-list"></div></section>';
  const uiManager = {
    currentConcepts: concepts,
    conceptsContainer: document.getElementById('concepts-list'),
    conceptsSection: document.getElementById('concepts-section'),
  };
  const module = new ConceptModule(uiManager);
  return { module, uiManager };
}

describe('ConceptModule — destaques da curadoria', () => {
  test('converte estrelas no mesmo formato e nas mesmas chaves de categories', () => {
    const { module } = makeModule();
    const concepts = [
      { category: 'Price Range', value: 'Expensive', highlighted: true },
      { category: 'Mood', value: 'Cozy' },
      { category: 'Mood', value: 'Lively', highlighted: true },
    ];
    expect(module.convertConceptsToHighlights(concepts)).toEqual({ price_range: ['Expensive'], mood: ['Lively'] });
    expect(module.convertConceptsToCategories(concepts)).toEqual({ price_range: ['Expensive'], mood: ['Cozy', 'Lively'] });
  });

  test('nunca marcado continua sem o campo; marcado ou já existente manda o campo', () => {
    const { module } = makeModule();
    const plain = [{ category: 'Mood', value: 'Cozy' }];
    expect(module.highlightsPayload(plain, null)).toEqual({});
    expect(module.highlightsPayload(plain, { highlights: { mood: ['Cozy'] } })).toEqual({ highlights: {} });
    expect(module.highlightsPayload([{ category: 'Mood', value: 'Cozy', highlighted: true }], null)).toEqual({
      highlights: { mood: ['Cozy'] },
    });
  });

  test('refazer os conceitos com IA preserva as estrelas', () => {
    const { module } = makeModule();
    const before = [
      { category: 'Mood', value: 'Cozy', highlighted: true },
      { category: 'Drinks', value: 'Sake list', highlighted: true },
      { category: 'Mood', value: 'Loud' },
    ];
    const fromAi = [{ category: 'Mood', value: 'cozy' }, { category: 'Setting', value: 'Terrace' }];
    expect(module.mergeKeepingHighlights(before, fromAi)).toEqual([
      { category: 'Mood', value: 'cozy', highlighted: true },
      { category: 'Setting', value: 'Terrace' },
      { category: 'Drinks', value: 'Sake list', highlighted: true },
    ]);
  });

  test('a estrela aparece em cada conceito e alterna o destaque', async () => {
    const { module, uiManager } = makeModule([{ category: 'Mood', value: 'Cozy' }]);
    await module.renderConcepts();
    const star = uiManager.conceptsContainer.querySelector('.highlight-concept');
    expect(star.getAttribute('aria-pressed')).toBe('false');
    star.click();
    expect(uiManager.currentConcepts[0].highlighted).toBe(true);
    await Promise.resolve();
    expect(uiManager.conceptsContainer.querySelector('.highlight-concept').getAttribute('aria-pressed')).toBe('true');
  });
});
