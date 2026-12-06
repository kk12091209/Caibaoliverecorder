export function cycleDialogTab(event,dialog,selector='button:not(:disabled)') {
  if(event.key!=='Tab'||!dialog)return;
  const nodes=dialog.querySelectorAll(selector);
  if(!nodes.length){event.preventDefault();return;}
  const first=nodes[0],last=nodes[nodes.length-1];
  const leaving=event.shiftKey?first:last;
  if(dialog.ownerDocument.activeElement!==leaving)return;
  event.preventDefault();
  (event.shiftKey?last:first).focus();
}
