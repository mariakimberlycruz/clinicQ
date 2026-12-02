// Voice announcement: tone first (Marimba / recall / priority), then spoken text in each configured language (BR-45..)
const Voice=(()=>{
  const S={languages:['en','fil'],repeat:1,speed:.95,volume:1,style:'digits', // 'digits' = C-O-N 0 2 4 ; 'words' = twenty-four
    templates:{en:'Number {no}, please proceed to {room}.',fil:'Numero {no}, pumunta po sa {room}.'},
    recallTemplates:{en:'Calling again. Number {no}, {room}.',fil:'Muli pong tinatawag. Numero {no}, {room}.'}};
  fetch('/api/public/voice'+(location.search.includes('scope=')?'?'+location.search.slice(1):'')).then(r=>r.ok?r.json():{}).then(v=>{for(const k of ['languages','repeat','speed','volume','style'])if(v[k]!==undefined)S[k]=v[k];if(v.templates)Object.assign(S.templates,v.templates);if(v.recallTemplates)Object.assign(S.recallTemplates,v.recallTemplates)}).catch(()=>{});
  const tones={call:'marimba.mp3',recall:'recall.mp3',priority:'priority.mp3'};let unlocked=false,queue=[],busy=false;
  const speakNo=no=>S.style==='words'?no.replace(/-(\d+)/,(_,d)=>' '+Number(d)):no.replace(/-/g,' ').split('').join(' ').replace(/ {2,}/g,'  ');
  function playTone(src){return new Promise(res=>{const a=new Audio(src);a.volume=S.volume;a.onended=res;a.onerror=res;a.play().catch(res)})}
  function say(text,lang){return new Promise(res=>{if(!('speechSynthesis' in window))return res();const u=new SpeechSynthesisUtterance(text);u.lang=lang==='fil'?'fil-PH':'en-PH';u.rate=S.speed;u.volume=S.volume;
    const vs=speechSynthesis.getVoices();const v=vs.find(v=>v.lang.toLowerCase().startsWith(lang==='fil'?'fil':'en'))||vs.find(v=>v.lang.toLowerCase().startsWith('en'));if(v)u.voice=v;u.onend=res;u.onerror=res;speechSynthesis.speak(u)})}
  // Neural clips (made by tools/make-voice-clips.js). If every piece of a sentence has a clip, play the clips; otherwise use the browser voice.
  let clips=null;fetch('voice-clips/manifest.json').then(r=>r.ok?r.json():null).then(m=>{clips=m&&m.clips?m:null}).catch(()=>{});
  const slug=s=>String(s).toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g,'_').replace(/^_+|_+$/g,'');
  function plan(tpl,no,room,lang){if(!clips||!clips.clips[lang]||S.style==='words')return null;const have=new Set(clips.clips[lang]),out=[];
    for(const p of tpl.split(/(\{no\}|\{room\})/)){if(p==='{no}'){for(const ch of no.toUpperCase())if(/[A-Z0-9]/.test(ch))out.push('c_'+ch)}else if(p==='{room}')out.push('r_'+slug(room));else{const t=p.replace(/[.,;:!?]+/g,' ').trim();if(t)out.push('t_'+slug(t))}}
    return out.every(k=>have.has(k))?out.map(k=>`voice-clips/${lang}/${k}.mp3`):null}
  async function playClips(list){for(const src of list)await playTone(src)}
  async function run(j){
    j.log&&0;await playTone(j.recall?tones.recall:(j.priority?tones.priority:tones.call));
    for(let r=0;r<S.repeat;r++)for(const l of S.languages){const tpl=(j.recall?S.recallTemplates:S.templates)[l];const p=plan(tpl,j.ticketNo,j.room,l);if(p){Voice.last.push('[clips] '+p.join(' '));await playClips(p)}else{const t=tpl.replace('{no}',speakNo(j.ticketNo)).replace('{room}',j.room);Voice.last.push(t);await say(t,l)}}}
  async function pump(){if(busy)return;busy=true;while(queue.length){try{await run(queue.shift())}catch(e){}}busy=false}
  return{S,last:[],unlock(){unlocked=true},announce(j){queue.push(j);pump()}, // calls are queued so announcements never overlap
    set(o){Object.assign(S,o)}};
})();
