// Keep the complete recorded layout, with identical people shared across the
// events. The expanded view is an in-memory rendering detail, so progress
// updates, retries and restarts all persist the same packed snapshot.
export function freezeLinkmicEvents(job, events) {
  job.linkmicEvents = events;
  if (!events.length || events.some(event => !Array.isArray(event.participants))) return;

  const byContent = new Map(), people = [];
  let savings = 0;
  const frames = events.map(event => {
    const seats = event.participants.map(person => {
      const value = JSON.stringify(person) ?? 'null';
      let index = byContent.get(value);
      if (index === undefined) {
        index = people.length;
        people.push(person);
        byContent.set(value,index);
      } else {
        savings += value.length;
      }
      savings -= String(index).length;
      return index;
    });
    return {...event,participants:seats};
  });
  if (savings < 128 + people.length) return;
  job.linkmicTimeline = {people,frames};
  Object.defineProperty(job,'linkmicEvents',{enumerable:false});
}

export function restoreLinkmicEvents(job) {
  if (job.linkmicEvents !== undefined || job.linkmicTimeline === undefined) return;
  const timeline = job.linkmicTimeline;
  const malformed = () => new Error('导出任务连麦时间线异常，请重新创建导出。');
  if (!Array.isArray(timeline?.people) || !Array.isArray(timeline?.frames)) throw malformed();
  const {people,frames} = timeline;
  const events = frames.map(event => {
    if (!Array.isArray(event?.participants)) throw malformed();
    return {...event,participants:event.participants.map(index => {
      if (!Number.isInteger(index) || index<0 || index>=people.length) throw malformed();
      return people[index];
    })};
  });
  Object.defineProperty(job,'linkmicEvents',{value:events,writable:true,configurable:true});
}
