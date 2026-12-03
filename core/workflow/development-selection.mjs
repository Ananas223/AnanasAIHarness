import { randomUUID } from 'node:crypto';
import { bundleIdentity } from './development-plan.mjs';

// TASK-007 publishes these events after the store commits. TASK-008 uses the
// offer's tasks and token and correlates submission replies by token.
export const selectionEvents = Object.freeze({
  offer: 'development-selection-offer',
  accepted: 'development-selection-accepted',
  rejected: 'development-selection-rejected',
});

export function developmentSelection(store, plan) {
  const bundle = bundleIdentity(plan);
  const planned = new Map(plan.tasks.map(task => [task.id, task]));

  function checkBundle(state) {
    if (!state) throw new Error('Состояние запуска отсутствует.');
    if (state.bundle !== bundle) throw new Error('План выбора не совпадает с согласованным комплектом запуска ' + state.id + '.');
  }

  function checkPhase(state) {
    checkBundle(state);
    if (state.phase !== 'selection') {
      throw new Error('Выбор задач закрыт на этапе ' + state.phase + '.');
    }
  }

  function view(state) {
    checkBundle(state);
    const statuses = new Map(state.tasks.map(task => [task.id, task.status]));
    return {
      runId: state.id,
      phase: state.phase,
      groupId: state.groupId,
      token: state.phase === 'selection' ? state.token : null,
      tasks: plan.tasks.map(({ id, title, dependencies }) => ({
        id, title, status: statuses.get(id), dependencies: [...dependencies],
      })),
    };
  }

  // Call when entering or reopening selection. A saved token stays valid until
  // the user submits a valid selection for this offer.
  function offer() {
    const state = store.transition(draft => {
      checkPhase(draft);
      draft.token ??= randomUUID();
    });
    return { type: selectionEvents.offer, ...view(state) };
  }

  // The caller routes /select here and starts Developer only when state is
  // returned. A rejection includes the submitted token, even if it is stale.
  function select(text) {
    const [command, token = null, ...taskIds] = text.trim().split(/\s+/);
    let runId = null;
    try {
      const state = store.transition(draft => {
        runId = draft.id;
        checkPhase(draft);
        if (command !== '/select' || !token) {
          throw new Error('Укажите токен предложения и ID задач: /select <токен> <ID> [<ID> ...].');
        }
        if (token !== draft.token) {
          throw new Error('Токен предложения устарел или неизвестен. Используйте текущее предложение.');
        }
        if (!taskIds.length) throw new Error('Выберите хотя бы одну задачу.');

        const statuses = new Map(draft.tasks.map(task => [task.id, task.status]));
        const selected = new Set();
        for (const id of taskIds) {
          if (selected.has(id)) throw new Error(id + ': ID задачи указан повторно.');
          if (!planned.has(id)) throw new Error(JSON.stringify(id) + ': неизвестная задача.');
          const status = statuses.get(id);
          if (status === 'verified') throw new Error(id + ': задача уже успешно проверена.');
          if (status !== 'waiting') throw new Error(id + ': задача недоступна для выбора (' + status + ').');
          selected.add(id);
        }
        for (const id of selected) {
          for (const dependency of planned.get(id).dependencies) {
            if (!selected.has(dependency) && statuses.get(dependency) !== 'verified') {
              throw new Error(id + ': включите в выбор предшественника ' + dependency + ', он ещё не проверен.');
            }
          }
        }

        const groupId = randomUUID();
        draft.groups.push({
          id: groupId,
          taskIds: plan.tasks.filter(task => selected.has(task.id)).map(task => task.id),
          verification: [],
        });
        draft.groupId = groupId;
        draft.phase = 'developer';
        draft.token = null;
        draft.failure = null;
      });
      const group = state.groups.at(-1);
      return {
        state,
        event: { type: selectionEvents.accepted, runId, phase: state.phase, token, groupId: group.id, taskIds: [...group.taskIds] },
      };
    } catch (error) {
      return { event: { type: selectionEvents.rejected, runId, token, taskIds, reason: error.message } };
    }
  }

  return { view, offer, select };
}
