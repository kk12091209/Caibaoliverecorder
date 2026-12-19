import { computed, ref } from 'vue';
import { publicationAccountLabel } from './bilibili-publication.js';

// Each open form owns its draft. Polling a publication may refresh the
// account, but must never restore the draft over the user's input.
export function usePublicationFields() {
  const description = ref(''), tags = ref([]), tagInput = ref(null);
  const categoryId = ref(''), categoryValid = ref(false);
  const copyright = ref(''), source = ref('');
  const account = ref(null), accountError = ref('');
  const accountLabel = computed(() => publicationAccountLabel(account.value));

  function updateAccount(data) {
    account.value = data.account || null;
    accountError.value = data.accountError || '';
  }
  function loadDraft(data) {
    description.value = data.description || '';
    tags.value = data.tags ?? [];
    categoryId.value = String(data.categoryId ?? '');
    source.value = data.source || '';
  }
  function submission() {
    return {
      description: description.value.trim(), tags: tags.value, categoryId: categoryId.value,
      copyright: copyright.value, source: copyright.value === 2 ? source.value.trim() : '',
    };
  }
  return { description, tags, tagInput, categoryId, categoryValid, copyright, source,
    account, accountError, accountLabel, updateAccount, loadDraft, submission };
}
