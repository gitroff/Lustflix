// Filter share URLs only; keep the original database caption for indexing and search.
const shareUrl=/(?<![\w@])https?:\/\/(?:www\.)?videonext\.in\/s\/[a-z0-9_-]+(?:[/?#][^\s<>"'()\[\]{}]*)?/gi;
const bareLabel=/^(?:🔗\s*)?(?:link|video\s*link|videonext\s*link|share\s*link)?\s*[:：-]?\s*$/i;

export function filterCaption(value,enabled=true){
  const raw=String(value??'');
  if(!enabled)return raw;
  let changed=false;
  const lines=raw.split(/\r?\n/).flatMap(line=>{
    const cleaned=line.replace(shareUrl,'');
    if(cleaned===line)return [line];
    changed=true;
    if(bareLabel.test(cleaned.trim()))return [];
    const rest=cleaned.replace(/\s*🔗\s*$/u,'').trimEnd();
    return [rest];
  });
  return changed?lines.join('\n').replace(/\n{3,}/g,'\n\n').trim():raw;
}

// New plain-text caption explicitly replaces the source caption and any hidden
// link entities. No additional Telegram method or media reupload is needed.
export function deliveryPayload(chat,video,enabled=true){
  const payload={chat_id:chat,from_chat_id:video.chat,message_id:video.video_mid};
  if(enabled)payload.caption=filterCaption(video.title,true);
  return payload;
}
