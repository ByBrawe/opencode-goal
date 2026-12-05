"use strict";
// Host-provided SDK and Solid; no local filesystem or cross-plugin import.
const { Plugin, Panel, Command, MenuItem, Style }=require("@opencode/plugin/gui");
const {createEffect,onCleanup}=require("solid-js");
const TITLE="GoalX", KIND="goal", CLASS="bybrawe-goalx-status";
const STATUS_RPC=Object.freeze({
  "id": "opencode-goal-status",
  "methods": {
    "read": {
      "input": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "sessionID": {
            "type": "string",
            "minLength": 1,
            "maxLength": 256
          }
        },
        "required": [
          "sessionID"
        ]
      },
      "output": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "schemaVersion": {
            "type": "integer",
            "const": 1
          },
          "sessionID": {
            "type": "string"
          },
          "directory": {
            "type": "string"
          },
          "text": {
            "type": "string",
            "maxLength": 4096
          }
        },
        "required": [
          "schemaVersion",
          "sessionID",
          "directory",
          "text"
        ]
      }
    },
    "dashboard": {
      "input": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "sessionID": {
            "type": "string",
            "minLength": 1,
            "maxLength": 256
          }
        },
        "required": [
          "sessionID"
        ]
      },
      "output": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "schemaVersion": {
            "type": "integer",
            "const": 2
          },
          "sessionID": {
            "type": "string",
            "maxLength": 256
          },
          "directory": {
            "type": "string"
          },
          "text": {
            "type": "string",
            "maxLength": 4096
          },
          "ready": {
            "type": "boolean"
          },
          "token": {
            "type": "string",
            "maxLength": 64
          },
          "metrics": {
            "type": "array",
            "items": {
              "type": "object",
              "additionalProperties": false,
              "properties": {
                "label": {
                  "type": "string",
                  "maxLength": 60
                },
                "value": {
                  "type": "string",
                  "maxLength": 120
                }
              },
              "required": [
                "label",
                "value"
              ]
            },
            "maxItems": 10
          },
          "items": {
            "type": "array",
            "items": {
              "type": "object",
              "additionalProperties": false,
              "properties": {
                "id": {
                  "type": "string",
                  "maxLength": 256
                },
                "kind": {
                  "type": "string",
                  "maxLength": 20
                },
                "title": {
                  "type": "string",
                  "maxLength": 500
                },
                "status": {
                  "type": "string",
                  "maxLength": 40
                },
                "detail": {
                  "type": "string",
                  "maxLength": 500
                },
                "meta": {
                  "type": "string",
                  "maxLength": 500
                },
                "current": {
                  "type": "integer",
                  "minimum": 0
                },
                "total": {
                  "type": "integer",
                  "minimum": 0
                },
                "actions": {
                  "type": "array",
                  "items": {
                    "type": "string",
                    "maxLength": 20
                  },
                  "maxItems": 6
                }
              },
              "required": [
                "id",
                "kind",
                "title",
                "status",
                "detail",
                "meta",
                "current",
                "total",
                "actions"
              ]
            },
            "maxItems": 80
          }
        },
        "required": [
          "schemaVersion",
          "sessionID",
          "directory",
          "text",
          "ready",
          "token",
          "metrics",
          "items"
        ]
      }
    }
  },
  "events": {}
});
const css="\n.bybrawe-goalx-status {box-sizing:border-box;height:100%;overflow:auto;padding:14px;color:var(--text-base,inherit);font-size:12px}\n.bybrawe-goalx-status *{box-sizing:border-box}.bybrawe-goalx-status h2{font-size:16px;margin:0}.bybrawe-goalx-status h3{font-size:12px;margin:12px 0 6px}\n.bybrawe-goalx-status header,.bybrawe-goalx-status .actions{display:flex;gap:6px;align-items:center;flex-wrap:wrap}.bybrawe-goalx-status header{justify-content:space-between}\n.bybrawe-goalx-status button,.bybrawe-goalx-status input,.bybrawe-goalx-status textarea,.bybrawe-goalx-status select{font:inherit;color:inherit;background:var(--surface-raised,transparent);border:1px solid var(--border-base,#777);border-radius:6px;padding:7px 9px}\n.bybrawe-goalx-status button{cursor:pointer}.bybrawe-goalx-status button:disabled{opacity:.45;cursor:default}.bybrawe-goalx-status .primary{border-color:var(--text-accent,#6499e8)}.bybrawe-goalx-status .danger{border-color:var(--text-error,#c96767)}\n.bybrawe-goalx-status .metrics{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:7px;margin:12px 0}\n.bybrawe-goalx-status .metric,.bybrawe-goalx-status .item,.bybrawe-goalx-status form{border:1px solid var(--border-base,#777);border-radius:9px;padding:10px;margin-bottom:7px}\n.bybrawe-goalx-status .metric strong{display:block;font-size:17px;overflow-wrap:anywhere;margin-top:4px}.bybrawe-goalx-status .sub{opacity:.75;overflow-wrap:anywhere}\n.bybrawe-goalx-status .item strong{display:block;margin:5px 0;white-space:pre-wrap;overflow-wrap:anywhere}.bybrawe-goalx-status .item p{white-space:pre-wrap;overflow-wrap:anywhere;margin:5px 0}\n.bybrawe-goalx-status .pill{display:inline-block;padding:3px 6px;border-radius:5px;border:1px solid var(--border-base,#666);font-size:11px}\n.bybrawe-goalx-status .pill[data-state=active],.bybrawe-goalx-status .pill[data-state=proven],.bybrawe-goalx-status .pill[data-state=completed],.bybrawe-goalx-status .pill[data-state=runnable]{color:var(--text-success,#5dba82)}\n.bybrawe-goalx-status .pill[data-state=review],.bybrawe-goalx-status .pill[data-state=paused],.bybrawe-goalx-status .pill[data-state=waiting_user],.bybrawe-goalx-status .pill[data-state=in-flight]{color:var(--text-warning,#dca755)}\n.bybrawe-goalx-status .pill[data-state=failed],.bybrawe-goalx-status .pill[data-state=blocked]{color:var(--text-error,#e66c6c)}\n.bybrawe-goalx-status progress{width:100%;height:8px;accent-color:var(--text-accent,#6499e8)}.bybrawe-goalx-status textarea{width:100%;min-height:80px;resize:vertical;display:block;margin:6px 0}\n.bybrawe-goalx-status form label{display:block;margin:6px 0}.bybrawe-goalx-status form input[type=number]{width:85px;margin-left:8px}.bybrawe-goalx-status pre{white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.6;user-select:text}.bybrawe-goalx-status details{margin:10px 0}.bybrawe-goalx-status summary{cursor:pointer}\n";
function StatusView(ctx,props) {
  const tr=()=>String(ctx.locale?.locale?.()??"").toLowerCase().startsWith("tr");
  const t=(en,tu)=>tr()?tu:en;
  const el=(tag,cls,text)=>{const n=document.createElement(tag);if(cls)n.className=cls;if(text!==undefined)n.textContent=text;return n;};
  const button=(label,fn,cls)=>{const n=el("button",cls,label);n.type="button";n.addEventListener("click",()=>void fn());return n;};
  const root=el("section",CLASS);
  const header=el("header");const refresh=button(t("Refresh","Yenile"),()=>readStatus());
  header.append(el("h2","",TITLE),refresh);
  const connection=el("p","sub"), metrics=el("div","metrics"), cards=el("div"), formHost=el("div");
  connection.setAttribute("role","status");
  const raw=el("details");raw.append(el("summary","",t("Raw server status","Ham sunucu durumu")));const output=el("pre");raw.append(output);
  const notice=el("p","sub");notice.setAttribute("role","status");
  const footer=el("small","sub",t("Status reads use no model. Confirmed native commands can start work.","Durum sorguları model kullanmaz. Onaylanan native komutlar çalışma başlatabilir."));
  const auto=el("input");auto.type="checkbox";auto.checked=true;
  const autoLabel=el("label","sub");autoLabel.append(auto,document.createTextNode(t(" Auto refresh"," Otomatik yenile")));
  root.append(header,autoLabel,connection,metrics,cards,formHost,raw,notice,footer);
  let disposed=false,initialized=false,pending,timer,selected,snapshot,actionBusy=false,actionController,formIdentity;
  function scope(){
    const session=props.session, location=session?.location, server=session?.server;
    if(!session?.id||session.pending||!session.key||!location?.directory||!server?.connected)return undefined;
    return {key:session.key,id:session.id,client:server.client,directory:location.directory,workspaceID:location.workspaceID};
  }
  const same=(a,b)=>a===b||!!a&&!!b&&a.key===b.key&&a.id===b.id&&a.client===b.client&&a.directory===b.directory&&a.workspaceID===b.workspaceID;
  const current=ref=>!disposed&&!!ref&&same(ref,selected)&&same(ref,scope());
  function stop(){pending?.abort();pending=undefined;actionController?.abort();if(timer!==undefined)clearInterval(timer);timer=undefined;}
  function rpcOptions(ref,signal){return {signal,location:{directory:ref.directory,...(ref.workspaceID?{workspaceID:ref.workspaceID}:{})}};}
  function valid(data,ref){return data?.sessionID===ref.id&&data.directory===ref.directory&&typeof data.text==="string";}
  // Bound UI waiting even if an older host does not settle on abort.
  async function withRequestSignal(signal,fn){
    if(signal.aborted)throw Error("Request cancelled or timed out");
    let rejectAbort;
    const aborted=new Promise((_,reject)=>{rejectAbort=()=>reject(Error("Request cancelled or timed out"));});
    signal.addEventListener("abort",rejectAbort,{once:true});
    try{return await Promise.race([Promise.resolve().then(()=>{if(signal.aborted)throw Error("Request cancelled or timed out");return fn();}),aborted]);}
    finally{signal.removeEventListener("abort",rejectAbort);}
  }
  async function getDashboard(ref,signal){
    const data=await withRequestSignal(signal,()=>ref.client.rpc(STATUS_RPC).dashboard({sessionID:ref.id},rpcOptions(ref,signal)));
    if(!valid(data,ref)||data.schemaVersion!==2||typeof data.ready!=="boolean"||!Array.isArray(data.metrics)||!Array.isArray(data.items)||typeof data.token!=="string"||(data.ready&&!/^[a-f0-9]{64}$/.test(data.token)))throw Error("Invalid dashboard snapshot");
    return data;
  }
  function lifecycleConnected(data){return data?.metrics?.some(m=>m.label==="Lifecycle"&&m.value==="Connected")===true;}
  function lock(){
    refresh.disabled=disposed||!selected||actionBusy;
    const goal=snapshot?.items?.find(item=>item.kind==="goal");
    const mutable=!!goal&&!["handed_off","handoff_pending"].includes(goal.status);
    root.querySelectorAll("[data-control]").forEach(n=>{
      const intent=n.dataset.intent;
      n.disabled=actionBusy||!snapshot?.ready||!lifecycleConnected(snapshot)||(intent==="add"&&!!goal&&["handed_off","handoff_pending"].includes(goal.status))||(intent==="create"&&!!goal&&goal.status!=="completed")||
        ((intent==="edit"||intent==="budget")&&!mutable);
    });
  }
  const translations={"Goal health":"Hedef çalışma sağlığı",Lifecycle:"Çalışma bağlantısı",State:"Durum",Requirements:"Gereksinimler",Turns:"Tur",Tokens:"Token",Cost:"Maliyet",Runtime:"Süre",Queued:"Kuyruk",Jobs:"İşler",Runnable:"Çalışabilir",Paused:"Duraklatıldı",Runs:"Çalışma",Failures:"Hata","In flight":"Çalışıyor","More requirements":"Diğer gereksinimler","More jobs":"Diğer işler","Last host progress":"Son host ilerlemesi","Stalled turns":"İlerlemesiz tur","Last progress note":"Son ilerleme notu","Retry recovery":"Yeniden deneme","Continuation pending":"Devam isteği bekliyor","Recorded Todo plan":"Kayıtlı Todo planı"};
  const statusLabels={review:"İnceleme gerekiyor",active:"Aktif",paused:"Duraklatıldı",waiting_user:"Kullanıcı bekleniyor",blocked:"Engellendi",budget_limited:"Bütçe sınırı",usage_limited:"Kullanım sınırı",handoff_pending:"Devir bekliyor",handed_off:"Devredildi",completed:"Tamamlandı",pending:"Bekliyor",proven:"Kanıtlandı",failed:"Başarısız",unknown:"Bilinmiyor",queued:"Kuyrukta",activating:"Etkinleştiriliyor",recorded:"Kayıtlı",waiting:"Bekliyor",stale:"Eski kayıt"};
  const actionLabels={pause:["Pause","Duraklat"],resume:["Resume","Devam et"],clear:["Clear goal","Hedefi sil"],next:["Next goal","Sıradaki hedef"],now:["Run now","Şimdi çalıştır"],stop:["Stop / remove","Durdur / kaldır"]};
  function control(label,name,args,danger,expected){
    const owner=selected;
    const b=button(label,()=>{if(selected===owner&&current(owner))return execute(label,name,args,danger,expected);},danger?"danger":"");b.dataset.control="1";return b;
  }
  function cardFor(item,data){
    const card=el("article","item"),pill=el("span","pill",tr()?statusLabels[item.status]??item.status:item.status);pill.dataset.state=item.status;
    card.append(pill,el("strong","",tr()&&item.kind==="activity"?translations[item.title]??item.title:item.title));
    if(item.meta)card.append(el("p","sub",item.meta));if(item.detail)card.append(el("p","",item.detail));
    if(item.total>0){const bar=el("progress");bar.max=item.total;bar.value=Math.min(item.total,item.current);bar.setAttribute("aria-label",t("Recorded progress","Kayıtlı ilerleme"));card.append(bar,el("p","sub",item.current+" / "+item.total));}
    const actions=el("div","actions");
    for(const action of lifecycleConnected(data)?item.actions??[]:[]){
      if(!Object.hasOwn(actionLabels,action))continue;
      if(KIND==="goal"&&!["pause","resume","clear"].includes(action))continue;
      if(KIND==="loop"&&!["pause","resume","now","stop"].includes(action))continue;
      if(KIND==="loop"&&!/^[A-Za-z0-9_.-]{1,80}$/.test(item.id))continue;
      const label=t(...actionLabels[action]), name=KIND==="goal"?"goalx":"loop-"+action,args=KIND==="goal"?action:"id:"+item.id;
      actions.append(control(label,name,args,["clear","stop","pause"].includes(action),data));
    }
    if(actions.childNodes.length)card.append(actions);return card;
  }
  function render(data){
    const requirementsOpen=cards.querySelector("[data-requirements]")?.open ?? false;
    const activityOpen=cards.querySelector("[data-activity]")?.open ?? true;
    snapshot=data;metrics.replaceChildren();cards.replaceChildren();output.textContent=data?.text??"";
    if(!data?.ready){connection.textContent=t("Detailed status unavailable; controls disabled.","Ayrıntılı durum alınamadı; kontroller kapalı.");lock();return;}
    connection.textContent=lifecycleConnected(data)?t("Connected · ","Bağlı · ")+new Date().toLocaleTimeString():t("Read-only status. GoalX lifecycle unavailable or not reported; check the matching plugin and reload OpenCode.","Salt okunur durum. GoalX çalışma bağlantısı yok veya bildirilmemiş; eklenti sürümünü kontrol edip OpenCode’u yeniden yükle.");
    for(const metric of data.metrics.slice(0,10)){
      const box=el("div","metric");box.append(el("span","sub",tr()?translations[metric.label]??metric.label:metric.label),el("strong","",metric.value));metrics.append(box);
    }
    const primary=data.items.filter(i=>i.kind===(KIND==="goal"?"goal":"job"));
    for(const item of primary)cards.append(cardFor(item,data));
    if(!primary.length)cards.append(el("p","sub",t(KIND==="goal"?"No live Goal.":"No Loop jobs.",KIND==="goal"?"Aktif hedef yok.":"Loop işi yok.")));
    const activity=data.items.filter(i=>i.kind==="activity");
    if(activity.length){
      const section=el("details");section.dataset.activity="1";section.open=activityOpen;
      section.append(el("summary","",t("Recorded activity","Kayıtlı çalışma bilgisi")),el("p","sub",t("Persisted observations, not live execution or completion proof.","Kayıtlı gözlemlerdir; canlı çalışma veya tamamlanma kanıtı değildir.")));
      for(const item of activity)section.append(cardFor(item,data));cards.append(section);
    }
    const requirements=data.items.filter(i=>i.kind==="requirement");
    if(requirements.length){
      const section=el("details");section.dataset.requirements="1";section.open=requirementsOpen;const more=Number(data.metrics.find(m=>m.label==="More requirements")?.value);const total=Number.isSafeInteger(more)&&more>0?requirements.length+more:requirements.length;section.append(el("summary","",t("Requirements","Gereksinimler")+" ("+requirements.length+(total>requirements.length?" / "+total:"")+")"));
      for(const item of requirements)section.append(cardFor(item,data));cards.append(section);
    }
    const queue=data.items.filter(i=>i.kind==="queue");
    if(queue.length){
      cards.append(el("h3","",t("Goal queue","Hedef kuyruğu")));
      const activating=queue.some(item=>item.status==="activating");
      const rawTotal=data.metrics.find(m=>m.label==="Queued")?.value;
      const total=typeof rawTotal==="string"&&/^\d+$/.test(rawTotal)?Number(rawTotal):NaN;
      const knownTotal=Number.isSafeInteger(total)&&total>=queue.length;
      const mutableSession=!primary.some(item=>["handoff_pending","handed_off"].includes(item.status));
      for(const [index,item] of queue.entries()){
        const card=cardFor(item,data);
        card.prepend(el("p","sub",t("Position ","Sıra ")+(index+1)));
        if(mutableSession&&!activating&&item.status==="queued"&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(item.id)){
          const row=el("div","actions");
          if(index>0)row.append(control(t("Move up","Yukarı taşı"),"goalx","queue move "+item.id+" "+index,false,data));
          if(index+1<queue.length)row.append(control(t("Move down","Aşağı taşı"),"goalx","queue move "+item.id+" "+(index+2),false,data));
          row.append(control(t("Remove queued goal","Kuyruktan kaldır"),"goalx","queue remove "+item.id,true,data));
          card.append(row);
        }
        cards.append(card);
      }
      if(activating)cards.append(el("p","sub",t("Queue activation is in progress; changes are disabled.","Kuyruk etkinleştiriliyor; değişiklikler kapalı.")));
      if(knownTotal&&total>queue.length)cards.append(el("p","sub",t("Showing ","Gösterilen ")+queue.length+" / "+total));
      if(mutableSession&&!activating){
        if(!primary.length||primary[0].status==="completed")cards.append(control(t(...actionLabels.next),"goalx","next",false,data));
        // Never confirm a destructive clear with only the visible page count.
        if(knownTotal)cards.append(control(t("Clear queue ("+total+")","Kuyruğu temizle ("+total+")"),"goalx","queue clear",true,data));
        else cards.append(el("p","sub",t("Total queue size unavailable; clear disabled. Refresh using a matching server plugin.","Toplam kuyruk sayısı alınamadı; temizleme kapalı. Uyumlu sunucu eklentisiyle yenile.")));
      }
    }
    const live=primary[0];
    const identity=JSON.stringify(live?[live.id,String(live.meta??"").split(" · ").slice(0,2)]:[]);
    if(formIdentity!==identity){
      const hadForm=Boolean(formHost.firstChild);
      formHost.replaceChildren();formIdentity=identity;
      if(hadForm)notice.textContent=t("Goal identity/revision changed. The editor was reset to avoid applying old input to a new Goal.","Hedef kimliği/revizyonu değişti. Eski girdiyi yeni hedefe uygulamamak için düzenleyici sıfırlandı.");
    }
    if(!formHost.firstChild)buildForm();
    lock();
  }
  function buildForm(){
  const owner=selected;
  const form=el("form");form.addEventListener("submit",e=>e.preventDefault());
  form.append(el("h3","",t("Goal editor","Hedef düzenleyici")));
  const field=(label,tag,type,placeholder)=>{
    const wrapper=el("label","",label),input=el(tag);
    if(type)input.type=type;if(placeholder)input.placeholder=placeholder;
    input.setAttribute("aria-label",label);wrapper.append(input);return {wrapper,input};
  };
  const objective=field(t("Objective","Hedef"),"textarea",null,t("Describe the objective…","Hedefi yaz…"));objective.input.maxLength=8000;
  const mode=field(t("Completion mode","Tamamlanma modu"),"select");
  for(const [value,label] of [["",t("Default / keep existing","Varsayılan / mevcut modu koru")],["verified",t("Verified","Doğrulamalı")],["continuous",t("Continuous","Sürekli")]]){
    const option=el("option","",label);option.value=value;mode.input.append(option);
  }
  const number=(label,max,initial="",step="1")=>{
    const item=field(label,"input","number");item.input.min="0";item.input.max=String(max);item.input.step=step;item.input.value=initial;return item;
  };
  const turns=number(t("Maximum turns","Azami tur"),10000),tokens=number(t("Maximum tokens","Azami token"),1000000000),
    minutes=number(t("Maximum minutes","Azami dakika"),100000,"","0.1"),cost=number(t("Maximum cost (USD)","Azami maliyet (USD)"),100000,"","0.01");
  const criteria=field(t("Acceptance criteria (one per line)","Kabul ölçütleri (satır başına bir tane)"),"textarea"),constraints=field(t("Constraints (one per line)","Kısıtlar (satır başına bir tane)"),"textarea"),
    files=field(t("Required project files (one per line)","Gerekli proje dosyaları (satır başına bir tane)"),"textarea"),
    checks=field(t("Optional verification commands (one per line)","İsteğe bağlı doğrulama komutları (satır başına bir tane)"),"textarea");
  for(const item of [criteria,constraints,files,checks])item.input.maxLength=4000;
  form.append(objective.wrapper,mode.wrapper,turns.wrapper);
  const advanced=el("details");advanced.append(el("summary","",t("Contract and budget options","Sözleşme ve bütçe seçenekleri")),criteria.wrapper,constraints.wrapper,files.wrapper,checks.wrapper,tokens.wrapper,minutes.wrapper,cost.wrapper,
    el("p","sub",t("Blank limits preserve existing limits when editing; new goals default to 20 turns. Zero explicitly clears a limit. Verification commands can execute in the project; none are added automatically.","Boş sınırlar düzenlemede mevcut sınırları korur; yeni hedefler 20 turla başlar. Sıfır sınırı kaldırır. Doğrulama komutları projede çalışabilir; otomatik komut eklenmez.")));
  form.append(advanced);
  const quote=value=>'"'+value.replace(/\\/g,"\\\\").replace(/"/g,'\\"')+'"';
  const limits=()=>{
    const args=[];
    for(const [flag,item,whole] of [["--max-turns",turns,true],["--max-tokens",tokens,true],["--max-minutes",minutes,false],["--max-cost",cost,false]]){
      const raw=item.input.value.trim();if(!raw)continue;
      const value=Number(raw);
      if(!item.input.validity.valid||!Number.isFinite(value)||value<0||value>Number(item.input.max)||(whole&&!Number.isSafeInteger(value)))throw Error(t("Invalid budget limit.","Geçersiz bütçe sınırı."));
      args.push(flag,String(value));
    }return args;
  };
  const lineOptions=(flag,item)=>{
    const values=item.input.value.split(/\r?\n/).map(x=>x.trim()).filter(Boolean);
    if(values.length>30)throw Error(t("At most 30 entries per field.","Her alanda en fazla 30 satır."));
    return values.flatMap(value=>[flag,quote(value)]);
  };
  const row=el("div","actions");
  function make(action,label){
    const identity=formIdentity;
    const b=button(label,async()=>{
      if(selected!==owner||!current(owner)||formIdentity!==identity||!form.isConnected)return;
      try{
        let args;
        if(action==="budget"){
          const budget=limits();if(!budget.length)throw Error(t("Enter at least one budget limit.","En az bir bütçe sınırı gir."));
          args=["budget",...budget].join(" ");
        }else{
          const task=objective.input.value.trim().replace(/\s+/g," ");
          if(!task||task.length>8000)throw Error(t("Enter a valid objective.","Geçerli hedef gir."));
          const budget=limits();
          if(action!=="edit"&&!budget.includes("--max-turns"))budget.push("--max-turns","20");
          args=[...(action==="create"?[]:[action]),...(mode.input.value?["--"+mode.input.value]:[]),...budget,...lineOptions("--accept",criteria),...lineOptions("--constraint",constraints),...lineOptions("--file",files),...lineOptions("--check",checks),"--",quote(task)].join(" ");
        }
        await execute(label,"goalx",args,action==="edit",snapshot);
      }catch(err){notice.textContent=String(err?.message??err);}
    },"primary");b.dataset.control="1";b.dataset.intent=action;return b;
  }
  row.append(make("create",t("Create","Oluştur")),make("edit",t("Edit","Düzenle")),make("add",t("Queue","Kuyruğa ekle")),make("budget",t("Update budget only","Yalnız bütçeyi güncelle")));
  form.append(row);formHost.append(form);
}
  async function execute(label,name,args,danger,expected){
    const ref=scope(), owner=selected;
    const stillCurrent=()=>selected===owner&&current(ref);
    if(actionBusy||!stillCurrent()||!expected?.ready||!snapshot?.ready||!lifecycleConnected(snapshot)||snapshot.token!==expected.token)return;
    // Cancel a read started before confirmation; it must not replace the confirmed snapshot.
    pending?.abort();pending=undefined;
    actionBusy=true;lock();
    try{
      const ok=await ctx.dialogs.confirm({title:label,description:"/"+name+" "+args+"\n\n"+t("This acts on the selected session. Commands may start model work or run explicitly configured verification commands; GoalX pause/edit/clear can interrupt current work.","İşlem seçili oturumu etkiler. Model veya açıkça girilen doğrulama komutları çalışabilir. GoalX duraklatma/düzenleme/silme mevcut çalışmayı kesebilir."),confirm:label,danger});
      if(!ok||!stillCurrent())return;
      const controller=new AbortController();actionController=controller;
      const timeout=setTimeout(()=>controller.abort(),20000);
      try{
        const fresh=await getDashboard(ref,controller.signal);
        if(!stillCurrent()||controller.signal.aborted||!fresh.ready||!lifecycleConnected(fresh)||fresh.token!==expected.token)throw Error(t("State changed; refresh and retry.","Durum değişti; yenileyip tekrar dene."));
        const result=await withRequestSignal(controller.signal,()=>{
          if(!stillCurrent())throw Error(t("Session changed; command not sent.","Oturum değişti; komut gönderilmedi."));
          return ref.client.session.command({sessionID:ref.id,name,text:args,delivery:"steer"},{signal:controller.signal});
        });
        if(result?.accepted===false||result?.error||result?.data?.accepted===false||result?.data?.error)throw Error(t("Host rejected the command.","Host komutu reddetti."));
        if(controller.signal.aborted)throw Error("Command response not confirmed");
        if(stillCurrent())notice.textContent=t("Command accepted. Check the updated status; execution may still be pending.","Komut kabul edildi. Durumu kontrol et; çalışma henüz bekliyor olabilir.");
      }finally{clearTimeout(timeout);if(actionController===controller)actionController=undefined;}
    }catch(error){if(stillCurrent())notice.textContent=t("Command not confirmed: ","Komut doğrulanamadı: ")+String(error?.message??error);}
    finally{actionBusy=false;if(!disposed){lock();void readStatus();}}
  }
  async function readStatus(){
    if(disposed||pending||actionBusy)return;
    const ref=scope();if(!current(ref))return;
    const controller=new AbortController();pending=controller;const timeout=setTimeout(()=>controller.abort(),8000);
    const isCurrent=()=>current(ref)&&pending===controller;
    try{
      let data;
      try{data=await getDashboard(ref,controller.signal);}
      catch(error){
        if(controller.signal.aborted)throw error;
        const old=await withRequestSignal(controller.signal,()=>ref.client.rpc(STATUS_RPC).read({sessionID:ref.id},rpcOptions(ref,controller.signal)));
        if(!valid(old,ref)||old.schemaVersion!==1)throw error;
        data={ready:false,text:old.text,metrics:[],items:[],token:""};
      }
      if(isCurrent()){
      if(controller.signal.aborted)throw Error("Status request timed out");
      render(data);
    }
    }catch{if(isCurrent()){render(null);connection.textContent=t("Server status unavailable. Check the matching plugin.","Sunucu durumu alınamadı. Eklentiyi kontrol et.");}}
    finally{clearTimeout(timeout);if(pending===controller)pending=undefined;}
  }
  createEffect(()=>{
    const next=scope();if(initialized&&same(next,selected))return;initialized=true;
    stop();selected=next;snapshot=undefined;formIdentity=undefined;metrics.replaceChildren();cards.replaceChildren();formHost.replaceChildren();output.textContent="";notice.textContent="";
    refresh.disabled=!next||actionBusy;connection.textContent=next?t("Loading…","Yükleniyor…"):t("Waiting for a connected session…","Bağlı oturum bekleniyor…");
    if(next){void readStatus();timer=setInterval(()=>{if(auto.checked&&!document.hidden)void readStatus();},10000);}
  });
  const onVisibility=()=>{if(!document.hidden&&auto.checked)void readStatus();};
  document.addEventListener("visibilitychange",onVisibility);
  onCleanup(()=>{disposed=true;stop();document.removeEventListener("visibilitychange",onVisibility);});
  return root;
}
const definition = Plugin.define({ setup(ctx) {
  const tab={id:"status",title:TITLE,closable:"compact",fallback:true};
  const open=()=>{const session=ctx.sessions.current();if(!session){ctx.toast.show({title:TITLE,description:"Open an existing session first.",variant:"info"});return;}ctx.layout.open(ctx.id+":status",session,{tab:"select"});};
  ctx.add(Style,css);
  ctx.add(Panel,{id:"status",region:"side",width:410,list:input=>input.open.includes("status")?[tab]:[],render:props=>StatusView(ctx,props),mobile:{title:TITLE,kind:"menu",order:46}});
  ctx.add(Command,{id:"status.open",title:"Open "+TITLE+" dashboard",group:TITLE,section:"session",featured:true,slash:{name:"goalx-panel"},run:open});
  ctx.add(MenuItem,()=>{const session=ctx.sessions.current();return {menu:"session.panel",id:"status.open",title:TITLE,opened:!!session&&ctx.layout.state(ctx.id+":status",session)!=="closed",run:open};});
}});
module.exports={default:definition};
