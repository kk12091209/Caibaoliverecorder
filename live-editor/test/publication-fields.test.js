import assert from 'node:assert/strict';
import test from 'node:test';
import { usePublicationFields } from '../src/use-publication-fields.js';

test('account refresh preserves publication edits and does not share a draft between forms', () => {
  const quick = usePublicationFields(), auto = usePublicationFields();
  quick.loadDraft({ tags: ['日常'], categoryId: 3, source: '  转载地址  ' });
  quick.description.value = '  编辑后的简介  ';
  quick.copyright.value = 2;
  quick.updateAccount({ account: { uid: 42 } });
  assert.equal(quick.accountLabel.value, 'UID 42');
  quick.updateAccount({ accountError: '已失效' });
  assert.equal(quick.accountLabel.value, '');
  assert.deepEqual(quick.submission(), {
    description: '编辑后的简介', tags: ['日常'], categoryId: '3', copyright: 2, source: '转载地址',
  });
  quick.copyright.value = 1;
  assert.equal(quick.submission().source, '');
  assert.deepEqual(auto.submission(), { description: '', tags: [], categoryId: '', copyright: '', source: '' });
  assert.equal(auto.accountError.value, '');
});
