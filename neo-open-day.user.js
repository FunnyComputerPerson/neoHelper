// ==UserScript==
// @name         NEO Open Day — Attach + Offer helper
// @namespace    uts-drt
// @author       Dacheng Gu (Dacheng.gu@uts.edu.au)
// @match        https://neo.uts.edu.au/OA_HTML/*
// @include      *neo-test-page.html*
// @run-at       document-idle
// @grant        none
// @homepageURL  https://github.com/FunnyComputerPerson/neoHelper
// @supportURL   https://github.com/FunnyComputerPerson/neoHelper/issues
// @updateURL    https://raw.githubusercontent.com/FunnyComputerPerson/neoHelper/main/neo-open-day.user.js
// @downloadURL  https://raw.githubusercontent.com/FunnyComputerPerson/neoHelper/main/neo-open-day.user.js
// @version      3.37
// @description  Attach + create offers in bulk. Per-IRC field templates (editable, saved in-browser, exportable), Auto/Semi-Auto/Manual modes, Add-only/Offer-only scopes, per-candidate tracker flipped only after the NEO confirmation page, resumable. DRY-RUN build — validate in Semi-Auto on 1-2 candidates first.
// ==/UserScript==
(function(){
  "use strict";

  const VERSION="3.37", BUILD="30-July-2026";

  const CFG = {
    MODE:              "semi",      // "auto" | "semi" | "manual"  (loaded from ST.mode below)
    SCOPE:             "full",      // "full" | "add" | "offer"    (loaded from ST.scope below)
    SKIP_PASSTHROUGH:  true,        // Semi/Auto: auto-Next on no-input pages
    THROTTLE_MS:       1300,
    CSV_EVERY:         10,          // drop a checkpoint CSV every N finished candidates (0 = only at the end)
    // Last-resort only: used when the breadcrumb link and the Home tab are both absent AND this
    // browser has never captured a working one (captureHome stores the real, token-carrying URL in
    // NEO_OD_HOME on every visit). The session tokens that used to be pasted here — _ti, oapc, OAMC,
    // oas — went stale within the hour anyway, and had no business being in a file people read.
    HOME_URL:          "https://neo.uts.edu.au/OA_HTML/OA.jsp?page=/oracle/apps/irc/vacancy/webui/VacSrchPG&_ri=821&menu=Y&oaMenuLevel=3",
  };

  // ---------------- offer field template (all fields, from the live Create Offer page) ----------------
  // kind: text | date | select | lov ;  group drives the editor layout ;  vary=true → changes per IRC
  const GROUPS = ["Appointment","Dates","Grade & Costing","Conditions"];
  const TEMPLATE = [
    {id:"WorkHours",                       label:"Work hours per week",                         kind:"text",   def:"0",                 req:true,  group:"Appointment"},
    {id:"AdditionalAssignmentDetailsDFF0", label:"Assignment Type",                             kind:"select", def:"",                             group:"Appointment", opts:["","Contractor Assignment","Honorary Assignment","Relief Assignment","Reversionary Assignment","Secondment Assignment","Standard Assignment","Temp Change of Hours"]},
    {id:"ProposedStartDate",               label:"Proposed Start Date",                         kind:"date",   def:"@today",            req:true,  group:"Dates"},
    {id:"OfferDetailsFlex0",               label:"Proposed End Date",                           kind:"date",   def:"@eoy",                         group:"Dates"},
    {id:"OfferDetailsFlex1",               label:"No. of Part Year weeks per year",             kind:"text",   def:"",                             group:"Dates"},
    {id:"OfferDetailsFlex2",               label:"Start Date of 1st Part Year Period",          kind:"date",   def:"",                             group:"Dates"},
    {id:"OfferDetailsFlex3",               label:"End Date of 1st Part Year Period",            kind:"date",   def:"",                             group:"Dates"},
    {id:"OfferDetailsFlex7",               label:"Grade Step (for Non SSG/SSS)",                kind:"lov",    def:"",                  vary:true, group:"Grade & Costing"},
    {id:"OfferDetailsFlex12",              label:"Costing Organisation Unit",                   kind:"lov",    def:"",                  req:true, vary:true, group:"Grade & Costing"},
    {id:"OfferDetailsFlex13",              label:"Costing Activity",                            kind:"lov",    def:"",                  req:true, vary:true, group:"Grade & Costing"},
    {id:"OfferDetailsFlex11",              label:"Amount provided for Relocation expenses",     kind:"text",   def:"",                             group:"Grade & Costing"},
    {id:"OfferDetailsFlex14",              label:"Additional Costing Information",              kind:"text",   def:"",                             group:"Grade & Costing"},
    {id:"OfferDetailsFlex15",              label:"Further Information and/or Working Days",      kind:"text",   def:"",                             group:"Grade & Costing"},
    {id:"OfferDetailsFlex4",               label:"Reference Checks Attached on Review Page?",   kind:"select", def:"No",                req:true,  group:"Conditions", opts:["No","Yes"]},
    {id:"OfferDetailsFlex5",               label:"Right to Work Type",                          kind:"lov",    def:"Existing work rights valid for duration of the appointment", req:true, group:"Conditions"},
    {id:"OfferDetailsFlex6",               label:"Restraint of Trade clause Required?",         kind:"select", def:"No",                           group:"Conditions", opts:["","No","Yes"]},
    {id:"OfferDetailsFlex8",               label:"Probation period in months",                  kind:"select", def:"0",                 req:true,  group:"Conditions", opts:["0","3","6","9","12","15","18","21","24"]},
    {id:"OfferDetailsFlex9",               label:"Reason for no Probation Period",              kind:"text",   def:"Casual appointment",           group:"Conditions"},
    {id:"OfferDetailsFlex10",              label:"Is appointment conditional on a PhD being awarded?", kind:"select", def:"No",                    group:"Conditions", opts:["","No","Yes"]},
  ];
  const TMAP = Object.fromEntries(TEMPLATE.map(f=>[f.id,f]));

  // ---------------- state (persisted -> resumable) ----------------
  const LS="NEO_OD_STATE";
  const ST = (()=>{ try{ return Object.assign({cands:[],cur:null,force:null,running:false,log:[],mode:"semi",scope:"full",doneAck:false,csvSaved:false,scan:null,runId:"",csvSeq:0,csvAt:0}, JSON.parse(localStorage.getItem(LS)||"{}")); }catch(e){ return {cands:[],cur:null,force:null,running:false,log:[],mode:"semi",scope:"full",doneAck:false,csvSaved:false,scan:null,runId:"",csvSeq:0,csvAt:0}; } })();
  // The watcher tab is the same browser and the same origin, so it reads the list straight out of
  // localStorage; this channel only tells it when to look again. If BroadcastChannel isn't there,
  // the watcher falls back to the storage event and a slow poll, so it still keeps up.
  const BUS = (()=>{ try{ return new BroadcastChannel("neo-od"); }catch(e){ return null; } })();
  // Writing the run down is what makes it survive a closed tab, a crash, or a login timing out. It
  // used to be an unguarded setItem, called from four dozen places: if the browser refused it — a
  // managed fleet blocking site data, a full disk, a full quota — the exception travelled up through
  // markOffered/skipCand into run(), which stopped the run and showed a stack message to a casual.
  //
  // Now a refused write can never stop a run. If there is no room, the run log is shed first: the
  // candidate list is what the day depends on, the history is not. And a failure is remembered so
  // the panel can say so, because silently not saving looks exactly like saving.
  let saveFailed="";
  const saveNow = ()=>{ localStorage.setItem(LS, JSON.stringify(ST)); };
  const save = ()=>{
    try{ saveNow(); saveFailed=""; }
    catch(e){
      try{
        if(ST.log && ST.log.length>200){ ST.log=ST.log.slice(-200); saveNow(); saveFailed=""; }
        else saveFailed=(e&&e.name)||"could not save";
      }catch(e2){ saveFailed=(e2&&e2.name)||"could not save"; }
    }
    try{ if(BUS) BUS.postMessage({ev:"state"}); }catch(e){}
  };
  CFG.MODE  = ST.mode  || "semi";
  CFG.SCOPE = ST.scope || "full";

  const nowISO = ()=>new Date().toISOString().replace("T"," ").slice(0,19);
  const logEv=(email,ev,msg)=>{ ST.log.push({t:nowISO(),email:email||"",ev,msg:msg||""}); if(ST.log.length>2000)ST.log.shift(); save(); };
  const emailNorm=e=>(e||"").trim().toLowerCase();
  const findCand=e=>ST.cands.find(c=>emailNorm(c.email)===emailNorm(e));
  const statusOf=c=> c.skip?("Skipped: "+(c.note||"")) : (c.added&&c.offered)?"Done" : c.added?"Attached - offer pending":"Pending";
  // How far this person got, in one cell, in plain words — this is the column a manager reads in Excel
  // and the one they filter on. Kept separate from noteStatusFor() on purpose: that one still carries
  // the NEO-side wording the watch tab shows, and the two audiences want different sentences.
  const stageOf=c=> !c ? ""
    : c.skip    ? (c.note===SKIP_RATING_NO ? "Not proceeding - rated No" : "Stopped - "+(c.note||"error"))
    : c.sent    ? "Offer sent"
    : c.offered ? "Offer created"
    : c.added   ? "Attached"
    :             "Not started";
  // scope-aware "is this candidate finished for the current run?"
  const isDone=c=> CFG.SCOPE==="add" ? c.added : CFG.SCOPE==="offer" ? c.offered : (c.added&&c.offered);
  const nextIncomplete=()=>ST.cands.findIndex(c=>!c.skip && !isDone(c));
  const curCand=()=> (ST.cur!=null && ST.cands[ST.cur]) ? ST.cands[ST.cur] : null;
  // keep current candidate unless it's done (per scope) or skipped — then advance. Honour a forced step.
  function ensureCur(){ const c=curCand(); if(c && (ST.force || (!c.skip && !isDone(c)))) return c; const i=nextIncomplete(); ST.cur = i>=0?i:null; save(); return curCand(); }
  function targetStep(c){ if(!c)return null; if(ST.force)return ST.force;
    if(CFG.SCOPE==="add")   return !c.added?"attach":"done";
    if(CFG.SCOPE==="offer") return !c.offered?"offer":"done";
    return !c.added?"attach":!c.offered?"offer":"done"; }
  // status updates ONLY after confirmation
  // why: the run log should say how we know they're attached — we watched NEO confirm it, or we found
  // them already on the vacancy's applicant list. Those are different things to whoever reads the log.
  function markAdded(email,why){ const c=findCand(email); if(c&&!c.added){ c.added=true; c.ts=nowISO(); logEv(email,"added",why||"attach confirmed"); save(); } }
  function markOffered(email){ const c=findCand(email); if(c&&!c.offered){ c.offered=true; c.ts=nowISO(); logEv(email,"offered","offer submitted"); save(); } }
  function skipCand(email,note){ const c=findCand(email); if(c){ c.skip=true; c.note=note; logEv(email,"skip",note); } ST.cur=nextIncomplete(); if(ST.cur<0)ST.cur=null; ST.force=null; save(); }
  function unmarkAdded(email){ const c=findCand(email); if(c&&c.added){ c.added=false; logEv(email,"unadded","manually unmarked"); save(); } }
  function unmarkOffered(email){ const c=findCand(email); if(c&&c.offered){ c.offered=false; logEv(email,"unoffered","manually unmarked"); save(); } }
  function resetProcess(){ ST.cur=null; ST.force=null; ST.running=false; logEv("","reset","process reset (pointer cleared, paused); tracker kept"); save(); }
  function importEmails(text){
    // Robustly extract clean addresses from ANY paste: one-per-line, CSV (quoted or multi-column),
    // comma/semicolon/space/tab lists, an Excel column or row, or "Name <email>" / mailto: forms.
    const seen=new Set(), list=[];
    (String(text||"").match(/[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/g)||[])
      .forEach(m=>{ const e=m.trim().replace(/[.,;]+$/,""); const k=emailNorm(e); if(k&&!seen.has(k)){ seen.add(k); list.push(e); } });
    let add=0,re=0;
    list.forEach(e=>{ const c=findCand(e);
      if(!c){ ST.cands.push({email:e,added:false,offered:false,sent:false,skip:false,note:"",ts:"",addCount:1,noteWritten:"",noteTs:""}); add++; }
      else { c.addCount=(c.addCount||1)+1; re++; if(c.skip){ c.skip=false; c.note=(c.note?c.note+"; ":"")+"re-added"; logEv(e,"retry","re-added via import (un-skipped, kept)"); } } });
    save(); return {add,re}; }
  function setMode(m){ CFG.MODE=m; ST.mode=m; save(); run(); }
  function setScope(s){ CFG.SCOPE=s; ST.scope=s; ST.force=null; save(); run(); }

  // ---------------- helpers ----------------
  const norm=s=>(s||"").replace(/\s+/g," ").trim().toLowerCase();
  const esc=s=>String(s==null?"":s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");
  const isManual=()=>CFG.MODE==="manual";
  const modeLabel=()=>({auto:"AUTO",semi:"SEMI-AUTO",manual:"MANUAL"}[CFG.MODE]||"SEMI-AUTO");
  const scopeLabel=()=>({full:"FULL",add:"ADD ONLY",offer:"OFFER ONLY"}[CFG.SCOPE]||"FULL");
  // plain-English one-liners for the low-literacy Task/Automation captions + tooltips
  const SCOPE_DESC={ full:"Attach the candidate, then create and submit their offer.", add:"Only attach candidates to the vacancy — no offers.", offer:"Only create offers (for candidates already attached)." };
  const MODE_DESC={ manual:"Fills the offer fields; you advance each page yourself with Next Step (nothing is auto-clicked).", semi:"Fills and clicks through every page for you, then stops at the final Send offer so you make the last click.", auto:"Fills and clicks through everything, including the final Send offer." };
  const nativeSet=(el,val)=>{ const p=el instanceof HTMLSelectElement?HTMLSelectElement.prototype:HTMLInputElement.prototype; const d=Object.getOwnPropertyDescriptor(p,"value"); (d&&d.set)?d.set.call(el,val):el.value=val; };
  const todayDMY=()=>{ const d=new Date(),M=["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"]; return `${String(d.getDate()).padStart(2,"0")}-${M[d.getMonth()]}-${d.getFullYear()}`; };
  const eoyDMY=()=>`31-Dec-${new Date().getFullYear()}`;
  const resolveVal=v=> v==="@today"?todayDMY() : v==="@eoy"?eoyDMY() : v;   // date tokens
  const vis=el=>el&&el.offsetParent!==null;
  const btnByText=re=>[...document.querySelectorAll("button, input[type=button], input[type=submit], a")].find(b=>vis(b)&&re.test((b.textContent||b.value||"").trim()));
  const nextBtn=()=>[...document.querySelectorAll('button[title="Next"]')].find(vis);
  const homeLink=()=>document.getElementById("IRC_CM_VACANCY_SEARCH");   // "Manage or Attach Applicant" (the hub)
  const homeTab=()=>document.getElementById("IRC_MANAGER_SUB_MENU");     // top "Home" tab
  const lastHome=()=>{ try{return localStorage.getItem("NEO_OD_HOME");}catch(e){return null;} };
  const captureHome=()=>{ const l=homeLink(); if(l && /^https?:/i.test(l.href)){ try{localStorage.setItem("NEO_OD_HOME",l.href);}catch(e){} } };
  const goHome=()=>{ const l=homeLink(); if(l){ l.click(); return; } const h=homeTab(); if(h){ h.click(); return; } location.href=lastHome()||CFG.HOME_URL; };
  const download=(name,text,type)=>{ const b=new Blob([text],{type:type||"text/plain"}); const a=document.createElement("a"); a.href=URL.createObjectURL(b); a.download=name; document.body.appendChild(a); a.click(); a.remove(); };
  // Same thing for a spreadsheet, which is bytes rather than text.
  const downloadBytes=(name,bytes,type)=>{ const b=new Blob([bytes],{type:type||"application/octet-stream"});
    const a=document.createElement("a"); a.href=URL.createObjectURL(b); a.download=name; document.body.appendChild(a); a.click(); a.remove(); };
  const csvCell=s=>`"${String(s==null?"":s).replace(/"/g,'""')}"`;

  // ---- Run identity ------------------------------------------------------------------------------
  // Every tracker file says which run wrote it and which vacancy it was for. Without that, two files
  // from two vacancies are indistinguishable in a Downloads folder — and resuming from the wrong one
  // marks people Added=Y against a vacancy they were never attached to. applyRoster only ever moves
  // people forwards (invariant 6), so that mark can never be walked back. This is the cheap guard.
  const RUNID=()=>{ if(!ST.runId){ ST.runId="R"+Math.random().toString(36).slice(2,6).toUpperCase(); save(); } return ST.runId; };
  const runIrc=()=>{ try{ return activeIrc()||PF.activeIrc||""; }catch(e){ return ""; } };

  // The last line of every tracker file. It carries the number of people the file SHOULD contain, so a
  // short file can say so. The usual cause is not a crash — it is somebody filtering the sheet in Excel
  // and copying only the visible rows. It deliberately has no "@" in the Email cell, which means every
  // reader ever shipped already skips it: resumeFromCSV drops rows whose Email cell has no "@".
  const SENTINEL="END OF FILE";
  const sentinelRow=()=>{ const n=ST.cands.length;
    return [`${SENTINEL} - ${n} ${n===1?"person":"people"}`,"","","","","","",
            `run ${RUNID()} - vacancy ${runIrc()||"not set"} - saved ${nowISO()} - helper v${VERSION}`, RUNID()]; };

  // The tracker, as plain rows. Both the spreadsheet and the CSV are rendered from this one shape so
  // the two can never drift into disagreeing about what a column means.
  const TRACKER_HEAD=["Email","Added","Offered","Offer sent","Status","Progress","Last Updated","Notes","Run ID"];
  function trackerRows(){ const rows=[TRACKER_HEAD.slice()];
    ST.cands.forEach(c=>rows.push([c.email, c.added?"Y":"N", c.offered?"Y":"N", c.sent?"Y":"N", statusOf(c), stageOf(c), c.ts||"", c.note||"", RUNID()]));
    rows.push(sentinelRow());
    return rows; }
  function trackerCSV(){ return trackerRows().map(r=>r.map(csvCell).join(",")).join("\r\n"); }

  // ============ Spreadsheet (.xlsx) ============
  // Written so the three Y/N columns and Progress are DROPDOWNS. A spreadsheet cannot be told "this
  // cell may only say Y or N" — that is a workbook feature, and CSV has no workbook. So the file the
  // approving manager edits is a real .xlsx, and the helper reads their edits back out of it.
  //
  // An .xlsx is a ZIP of XML parts, so this needs a ZIP writer and a ZIP reader. Writing uses the
  // "stored" method, which needs no compressor at all. Reading has to handle DEFLATE, because Excel
  // re-compresses everything when a person saves — that comes from the browser's own
  // DecompressionStream("deflate-raw"), so there is still no library and no build step.
  const XL_CHOICES = {
    1:["Y","N"], 2:["Y","N"], 3:["Y","N"],                       // Added · Offered · Offer sent
    5:["Not started","Attached","Offer created","Offer sent","Not proceeding - rated No"],
  };
  const xesc=s=>String(s==null?"":s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");
  const xcol=n=>{ let s=""; n++; while(n>0){ const m=(n-1)%26; s=String.fromCharCode(65+m)+s; n=(n-m-1)/26; } return s; };
  function crc32(buf){ let c,crc=0xFFFFFFFF;
    for(let i=0;i<buf.length;i++){ c=(crc^buf[i])&0xFF;
      for(let k=0;k<8;k++) c = c&1 ? (c>>>1)^0xEDB88320 : c>>>1;
      crc=(crc>>>8)^c; }
    return (crc^0xFFFFFFFF)>>>0; }
  function zipStore(files){
    const enc=s=>new TextEncoder().encode(s);
    const u16=n=>[n&255,(n>>>8)&255], u32=n=>[n&255,(n>>>8)&255,(n>>>16)&255,(n>>>24)&255];
    const parts=[], central=[]; let offset=0;
    files.forEach(f=>{ const name=enc(f.name), crc=crc32(f.data), len=f.data.length;
      const local=[].concat(u32(0x04034b50),u16(20),u16(0),u16(0),u16(0),u16(0),u32(crc),u32(len),u32(len),u16(name.length),u16(0));
      parts.push(new Uint8Array(local),name,f.data);
      central.push(new Uint8Array([].concat(u32(0x02014b50),u16(20),u16(20),u16(0),u16(0),u16(0),u16(0),
        u32(crc),u32(len),u32(len),u16(name.length),u16(0),u16(0),u16(0),u16(0),u32(0),u32(offset))),name);
      offset+=local.length+name.length+len; });
    const cdLen=central.reduce((n,a)=>n+a.length,0);
    const eocd=new Uint8Array([].concat(u32(0x06054b50),u16(0),u16(0),u16(files.length),u16(files.length),u32(cdLen),u32(offset),u16(0)));
    const all=parts.concat(central,[eocd]), total=all.reduce((n,a)=>n+a.length,0);
    const out=new Uint8Array(total); let p=0; all.forEach(a=>{ out.set(a,p); p+=a.length; });
    return out; }
  function xlsxSheet(rows){
    const last=Math.max(rows.length,2)+200;   // leave room below for rows a person adds by hand
    const body=rows.map((r,ri)=>`<row r="${ri+1}">`+r.map((v,ci)=>
      `<c r="${xcol(ci)}${ri+1}" t="inlineStr"><is><t xml:space="preserve">${xesc(v)}</t></is></c>`).join("")+`</row>`).join("");
    const dvs=Object.keys(XL_CHOICES).map(k=>{ const c=xcol(+k);
      return `<dataValidation type="list" allowBlank="1" showInputMessage="1" showErrorMessage="1" `+
             `errorTitle="Not one of the choices" error="Choose a value from the list." `+
             `sqref="${c}2:${c}${last}"><formula1>"${XL_CHOICES[k].join(",")}"</formula1></dataValidation>`; }).join("");
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`+
      `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">`+
      `<cols><col min="1" max="1" width="38" customWidth="1"/><col min="5" max="6" width="30" customWidth="1"/>`+
      `<col min="8" max="8" width="34" customWidth="1"/></cols>`+
      `<sheetData>${body}</sheetData>`+
      `<dataValidations count="${Object.keys(XL_CHOICES).length}">${dvs}</dataValidations></worksheet>`; }
  function trackerXLSX(){
    const enc=s=>new TextEncoder().encode(s);
    return zipStore([
      {name:"[Content_Types].xml", data:enc(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`+
        `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`+
        `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>`+
        `<Default Extension="xml" ContentType="application/xml"/>`+
        `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>`+
        `<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`)},
      {name:"_rels/.rels", data:enc(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`+
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`+
        `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`)},
      {name:"xl/workbook.xml", data:enc(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`+
        `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">`+
        `<sheets><sheet name="Open Day" sheetId="1" r:id="rId1"/></sheets></workbook>`)},
      {name:"xl/_rels/workbook.xml.rels", data:enc(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`+
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`+
        `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`)},
      {name:"xl/worksheets/sheet1.xml", data:enc(xlsxSheet(trackerRows()))},
    ]); }

  // ---- reading a spreadsheet back ----------------------------------------------------------------
  const xunesc=s=>String(s==null?"":s)
    .replace(/&lt;/g,"<").replace(/&gt;/g,">").replace(/&quot;/g,'"').replace(/&apos;/g,"'")
    .replace(/&#x([0-9a-fA-F]+);/g,(m,h)=>String.fromCodePoint(parseInt(h,16)))
    .replace(/&#(\d+);/g,(m,d)=>String.fromCodePoint(parseInt(d,10)))
    .replace(/&amp;/g,"&");   // last, or an escaped &amp;lt; would decode twice
  async function unzipParts(buf){
    const dv=new DataView(buf), u8=new Uint8Array(buf), out={};
    let eocd=-1; for(let i=u8.length-22;i>=0;i--){ if(dv.getUint32(i,true)===0x06054b50){ eocd=i; break; } }
    if(eocd<0) throw new Error("that file is not a spreadsheet");
    const count=dv.getUint16(eocd+10,true); let p=dv.getUint32(eocd+16,true);
    for(let n=0;n<count;n++){
      if(dv.getUint32(p,true)!==0x02014b50) throw new Error("that spreadsheet looks damaged");
      const method=dv.getUint16(p+10,true), csize=dv.getUint32(p+20,true);
      const nameLen=dv.getUint16(p+28,true), extraLen=dv.getUint16(p+30,true), cmtLen=dv.getUint16(p+32,true);
      const lho=dv.getUint32(p+42,true);
      const name=new TextDecoder().decode(u8.subarray(p+46,p+46+nameLen));
      // The local header repeats these lengths and they can differ from the central directory's copy.
      const start=lho+30+dv.getUint16(lho+26,true)+dv.getUint16(lho+28,true);
      const raw=u8.subarray(start,start+csize);
      let bytes;
      if(method===0) bytes=raw;
      else if(method===8){
        if(typeof DecompressionStream==="undefined") throw new Error("this browser is too old to open .xlsx files — use Chrome or Edge");
        bytes=new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream("deflate-raw"))).arrayBuffer());
      } else throw new Error("that spreadsheet uses a compression this helper cannot read");
      out[name]=new TextDecoder("utf-8").decode(bytes);
      p+=46+nameLen+extraLen+cmtLen; }
    return out; }
  const xrefCol=r=>{ const m=/^([A-Z]+)/.exec(r||""); if(!m) return 0; let n=0;
    for(let i=0;i<m[1].length;i++) n=n*26+(m[1].charCodeAt(i)-64); return n-1; };
  function xSharedStrings(xml){ if(!xml) return [];
    return (xml.match(/<si>[\s\S]*?<\/si>/g)||[]).map(si=>(si.match(/<t[^>]*>([\s\S]*?)<\/t>/g)||[])
      .map(t=>xunesc(t.replace(/<t[^>]*>/,"").replace(/<\/t>/,""))).join("")); }
  function xSheetRows(xml,shared){
    const rows=[];
    (xml.match(/<row[^>]*>[\s\S]*?<\/row>/g)||[]).forEach(rowXml=>{
      const rn=parseInt((/r="(\d+)"/.exec(rowXml)||[])[1]||"0",10)-1; if(rn<0) return;
      const cells=[];
      (rowXml.match(/<c[^>]*\/>|<c[^>]*>[\s\S]*?<\/c>/g)||[]).forEach(c=>{
        const ref=(/r="([A-Z]+\d+)"/.exec(c)||[])[1]||"", type=(/t="([^"]+)"/.exec(c)||[])[1]||"n";
        let v="";
        if(type==="inlineStr") v=(c.match(/<t[^>]*>([\s\S]*?)<\/t>/g)||[])
          .map(t=>xunesc(t.replace(/<t[^>]*>/,"").replace(/<\/t>/,""))).join("");
        else { const raw=(/<v>([\s\S]*?)<\/v>/.exec(c)||[])[1];
          if(raw!=null) v = type==="s" ? (shared[parseInt(raw,10)]||"") : xunesc(raw); }
        cells[xrefCol(ref)]=v; });
      rows[rn]=cells; });
    const width=rows.reduce((w,r)=>Math.max(w,(r||[]).length),0);
    return rows.map(r=>{ r=r||[]; for(let i=0;i<width;i++) if(r[i]==null) r[i]=""; return r; })
               .filter(r=>r.some(v=>String(v).trim()!=="")); }
  async function xlsxToRows(buf){
    const parts=await unzipParts(buf);
    const sheet=Object.keys(parts).find(n=>/^xl\/worksheets\/sheet\d+\.xml$/.test(n));
    if(!sheet) throw new Error("there is no sheet in that file");
    return xSheetRows(parts[sheet], xSharedStrings(parts["xl/sharedStrings.xml"])); }

  // ---- End-of-run CSV, and picking a run back up from one ---------------------------------------
  // When a run finishes, the list is saved to your Downloads straight away — before anything can be
  // cleared, before the browser is closed, before somebody else logs in. The BOM keeps Excel happy
  // with the addresses. It saves once per finished run (ST.csvSaved), so it can't spam the folder.
  const csvStamp=()=>{ const d=new Date(), p=n=>String(n).padStart(2,"0");
    return `${d.getFullYear()}-${p(d.getMonth()+1)}-${p(d.getDate())} ${p(d.getHours())}${p(d.getMinutes())}`; };
  // The run id and sequence go on the end of the name, so an ordinary alphabetical listing puts the
  // newest file last. That makes the instruction one sentence a tired person can follow: open your
  // Downloads folder, sort by name, take the bottom one.
  const csvName=kind=>`NEO Open Day - ${kind} ${runIrc()?runIrc()+" ":""}${csvStamp()} - ${RUNID()}-${String(ST.csvSeq||0).padStart(2,"0")}.xlsx`;
  function writeTracker(kind){
    ST.csvSeq=(ST.csvSeq||0)+1; save();
    try{ downloadBytes(csvName(kind), trackerXLSX(),
           "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"); return true; }
    catch(e){ logEv("","csv","could not write the spreadsheet: "+(e&&e.message||e)); return false; } }
  function saveRunCSV(){
    if(ST.csvSaved) return false;
    ST.csvSaved=true; save();
    if(!writeTracker("run finished")) return false;
    logEv("","csv","run finished — candidate list saved to Downloads"); return true; }

  // ---- Checkpoints part-way through a run --------------------------------------------------------
  // saveRunCSV() only fires when the whole run finishes. Close the browser, lose the login, or hand the
  // machine to somebody else at candidate 60, and that file never existed at all — leaving this
  // browser's localStorage as the only record, which is exactly what a handover cannot reach.
  // So a checkpoint lands every CSV_EVERY finished candidates: often enough that little is ever lost,
  // rare enough that the Downloads folder stays readable.
  const doneCount=()=>ST.cands.filter(c=>!c.skip&&isDone(c)).length;
  // Saving cannot be confirmed from here. A browser that refuses a download — Chrome asks before it
  // lets a site save more than one file, and a refused prompt blocks every one after it — does not
  // raise an error: the click simply does nothing. So the helper cannot detect a blocked save, but it
  // CAN show what it last managed to write, and let a person notice the number has stopped moving.
  function saveStateHTML(){
    const T=TH(); if(!ST.cands.length) return "";
    // This browser has stopped being able to remember the run. It is not fatal — the helper still
    // reads what has been done from NEO itself, and the spreadsheet is still written — but somebody
    // has to know, because the one thing that looks identical to saving is not saving.
    if(saveFailed) return `<div style="margin-top:4px;font-size:11px;color:${COLORS.bad}"><b>This browser is not remembering the run.</b> `+
      `If it is closed now, the list here is lost. The helper can still work out what it has done by reading NEO, `+
      `and <b style="color:${T.text}">Export spreadsheet</b> still saves a copy &mdash; do that now.</div>`;
    const behind=doneCount()-(ST.csvLastN||0);
    if(!ST.csvLastT) return `<div style="margin-top:4px;font-size:11px;color:${T.muted}">Not saved to a file yet &mdash; the first save lands after ${CFG.CSV_EVERY} are finished. <b style="color:${T.text}">Export spreadsheet</b> saves one now.</div>`;
    return `<div style="margin-top:4px;font-size:11px;color:${T.muted}">Last saved to a file: <b style="color:${T.text}">${ST.csvLastN}</b> finished, ${esc(ST.csvLastT)}`+
      (behind>=CFG.CSV_EVERY*2
        ? ` &middot; <b style="color:${COLORS.warn}">${behind} finished since then</b> &mdash; if your browser asked about saving files and it was refused, press <b>Export spreadsheet</b> and allow it.`
        : "")+`</div>`; }
  function checkpointCSV(){
    if(!CFG.CSV_EVERY || !ST.cands.length) return false;
    const n=doneCount();
    if(n<CFG.CSV_EVERY || n-(ST.csvAt||0)<CFG.CSV_EVERY) return false;
    // Count it as done only AFTER the write has actually been attempted and not thrown. Advancing the
    // marker first meant a failed save was never retried — the run quietly carried on believing it had
    // a checkpoint it did not have.
    if(!writeTracker("checkpoint")) return false;
    ST.csvAt=n; ST.csvLastN=n; ST.csvLastT=noteStamp(); save();
    logEv("","csv",`checkpoint saved — ${n} finished so far`); return true; }

  // Quote-aware CSV reader: fields may contain commas, newlines and "" escaped quotes, and Excel
  // sometimes leaves a BOM on the front. Returns an array of rows, each an array of cells.
  function parseCSV(text){
    const s=String(text||"").replace(/^﻿/,""); const rows=[]; let row=[], f="", q=false;
    for(let i=0;i<s.length;i++){ const ch=s[i];
      if(q){ if(ch==='"'){ if(s[i+1]==='"'){ f+='"'; i++; } else q=false; } else f+=ch; }
      else if(ch==='"') q=true;
      else if(ch===","){ row.push(f); f=""; }
      else if(ch==="\n"){ row.push(f); f=""; rows.push(row); row=[]; }
      else if(ch!=="\r") f+=ch; }
    if(f.length||row.length){ row.push(f); rows.push(row); }
    return rows.filter(r=>r.length>1||(r[0]||"").trim()!==""); }

  // Read a saved tracker CSV and work out what it would change — without changing anything yet.
  // The CSV is the record of what actually happened in NEO, so where the two disagree the CSV wins.
  // Nobody is ever removed: emails in the file that aren't on your list are added.
  function resumeFromCSV(text){ return resumeFromRows(parseCSV(text)); }
  function resumeFromRows(rows){
    if(!rows.length) return {error:"That file looks empty."};
    const head=rows[0].map(h=>norm(h));
    const col=n=>head.indexOf(norm(n));
    const iE=col("Email"), iA=col("Added"), iO=col("Offered"), iS=col("Offer sent"), iSt=col("Status"), iT=col("Last Updated"), iN=col("Notes");
    if(iE<0) return {error:"That file has no <b>Email</b> column, so it isn't a NEO Open Day tracker CSV."};
    const yes=v=>/^y(es)?$/i.test(String(v||"").trim());
    // The closing sentinel, if this file has one. Files written before v3.34 do not, and that is fine —
    // they resume exactly as they always did. Scan every row rather than only the last, because Excel
    // will happily sort the sentinel into the middle and a manager may type below it.
    let declared=null, envelope="", fileIrc="";
    rows.forEach(r=>{ const m=/^END OF FILE\s*-\s*(\d+)\b/.exec(String(r[0]||"").trim()); if(!m) return;
      declared=parseInt(m[1],10);
      envelope=String((iN>=0?r[iN]:"")||r[r.length-2]||"").trim();
      const v=/vacancy\s+(\S+)/i.exec(envelope); if(v && !/^not$/i.test(v[1])) fileIrc=v[1]; });
    const plan={added:0, changed:0, same:0, rows:[], back:[], declared, envelope, fileIrc};
    rows.slice(1).forEach(r=>{
      const email=(r[iE]||"").trim(); if(!/@/.test(email)) return;
      const st=(r[iSt]||"").trim();
      const rec={ email, added:iA<0?false:yes(r[iA]), offered:iO<0?false:yes(r[iO]), sent:iS<0?false:yes(r[iS]),
                  skip:/^skipped/i.test(st), ts:iT<0?"":(r[iT]||"").trim(),
                  note:(iN>=0&&(r[iN]||"").trim()) || (/^skipped:\s*/i.test(st)?st.replace(/^skipped:\s*/i,""):"") };
      const c=findCand(email);
      if(!c) plan.added++;
      else if(c.added!==rec.added||c.offered!==rec.offered||!!c.sent!==rec.sent||!!c.skip!==rec.skip){ plan.changed++;
        // A file can now be edited by hand in Excel, so it can ask for things this browser believes
        // have already happened to be undone. Moving somebody BACKWARDS is the dangerous direction:
        // clearing Offered means the run will create their offer again. Forwards is ordinary catching
        // up. Collect the backward ones by name so a person is told before they agree to it.
        if(c.added && !rec.added)     plan.back.push(`${email}: attached → not attached`);
        if(c.offered && !rec.offered) plan.back.push(`${email}: offer created → no offer (their offer would be created again)`);
        if(c.sent && !rec.sent)       plan.back.push(`${email}: offer sent → not sent`);
      }
      else plan.same++;
      plan.rows.push(rec); });
    if(!plan.rows.length) return {error:"No email addresses were found in that file."};
    return {plan, apply:plan.rows}; }

  // Commit what resumeFromCSV worked out. Only called after you've seen the summary and said yes.
  function commitResume(apply){
    let add=0, upd=0;
    apply.forEach(r=>{ let c=findCand(r.email);
      if(!c){ c={email:r.email,added:false,offered:false,sent:false,skip:false,note:"",ts:"",addCount:1,noteWritten:"",noteTs:""}; ST.cands.push(c); add++; }
      else upd++;
      c.added=r.added; c.offered=r.offered; c.sent=r.sent; c.skip=r.skip;
      if(r.note) c.note=r.note; if(r.ts) c.ts=r.ts; });
    ST.cur=nextIncomplete(); if(ST.cur<0) ST.cur=null; ST.force=null;
    ST.doneAck=false; ST.csvSaved=false;
    logEv("","resume",`resumed from CSV — ${add} added, ${upd} updated from the file`);
    save(); return {add,upd}; }

  // The file picker. Kept out of the way until you press "Resume from CSV".
  function pickResumeCSV(){
    const inp=document.createElement("input"); inp.type="file";
    // Spreadsheets are what the helper writes now. CSVs are still accepted, because there are files
    // in the field from earlier versions and refusing them would strand a run.
    inp.accept=".xlsx,.csv,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    inp.style.display="none"; document.body.appendChild(inp);
    inp.onchange=async()=>{ const f=inp.files&&inp.files[0]; if(!f){ inp.remove(); return; }
      inp.remove();
      let res;
      try{
        // Decide by content, not by the name — people rename files, and a spreadsheet always starts
        // with the ZIP magic "PK\3\4".
        const head=new Uint8Array(await f.slice(0,4).arrayBuffer());
        const isZip = head[0]===0x50 && head[1]===0x4B && head[2]===0x03 && head[3]===0x04;
        res = isZip ? resumeFromRows(await xlsxToRows(await f.arrayBuffer()))
                    : resumeFromCSV(await f.text());
      }catch(e){ alert("Couldn't read that file.\n\n"+((e&&e.message)||e)); return; }
      {
        if(res.error){ alert("Couldn't read that file.\n\n"+res.error.replace(/<[^>]+>/g,"")); return; }
        const p=res.plan;
        // Two things worth saying out loud before anybody presses yes. Neither of them blocks: a resume
        // refused at 11am on Open Day is worse than a resume with a warning on it.
        let warn="";
        // A file with fewer rows than it says it has. Almost never a crash — nearly always somebody
        // filtered the sheet in Excel and copied across only the rows they could see.
        if(p.declared!=null && p.declared>p.rows.length)
          warn+=`\nCAREFUL: this file says it holds ${p.declared} ${p.declared===1?"person":"people"}, but only `+
                `${p.rows.length} ${p.rows.length===1?"is":"are"} in it. Someone may have copied part of the sheet. `+
                `Anyone missing from the file simply stays as they are — nobody is removed.\n`;
        // The wrong vacancy's tracker. This one really matters: loading it would mark people Added=Y
        // against a vacancy they were never attached to, and that mark can never be undone.
        const here=runIrc();
        if(p.fileIrc && here && norm(p.fileIrc)!==norm(here))
          warn+=`\nCAREFUL: this file was saved for vacancy ${p.fileIrc}, but this run is set to ${here}. `+
                `Loading it would mark people as attached to the wrong vacancy, and that cannot be undone. `+
                `Check you have the right file.\n`;
        // Somebody has edited the sheet so it undoes work this browser has already seen happen. That
        // is the direction that causes real actions to be repeated, so it is named person by person
        // rather than folded into a count.
        if(p.back.length)
          warn+=`\nCAREFUL: this file undoes ${p.back.length} ${p.back.length===1?"thing":"things"} that this browser `+
                `saw happen:\n`+p.back.slice(0,8).map(s=>"    "+s).join("\n")+
                (p.back.length>8?`\n    ...and ${p.back.length-8} more`:"")+
                `\nIf that is not what you meant, press Cancel and check the sheet.\n`;
        const msg=`Resume from "${f.name}"?\n\n`+warn+
          `${p.rows.length} ${p.rows.length===1?"person":"people"} in the file:\n`+
          `  ${p.added} not on your list yet — will be added\n`+
          `  ${p.changed} already on your list — the file's status will be used\n`+
          `  ${p.same} already match\n\n`+
          `Where the two disagree, the file wins — it's the record of what actually happened in NEO.\nNobody is removed.`;
        if(!confirm(msg)) return;
        const r=commitResume(res.apply);
        alert(`Resumed. ${r.add} added, ${r.upd} updated.\n\nCheck the list, then press Start when you're ready.`);
        run(); } };
    inp.click(); }

  // ============ Application Notes: the shared record ============
  // This browser's list only exists in this browser. NEO's Application Notes are visible to everyone
  // who can see the vacancy — including the approving manager on their own machine. From v3.30 the
  // helper writes its own progress there too, so a run can be picked up from NEO alone.
  //
  // In NEO, Application Notes is an OAF *attachment* region ("Add" opens the Add Attachment page),
  // so notes STACK rather than overwrite. That suits us: each stage appends a line and you keep the
  // whole trail. Everything the helper writes starts with the marker below, and the helper only ever
  // reads or acts on notes carrying it — anything a person typed by hand is left completely alone.
  const NOTE_MARK  = "Managed by NEO Helper";
  const NOTE_SEP   = " | ";
  const NOTE_ATTACHED = "Attached";
  const NOTE_OFFERED  = "Offered, Waiting for Manager Approval";
  const NOTE_SENT     = "Offer Sent, Complete";
  // A manager rating someone "No" is a decision, not a fault — it gets its own plain line so nobody
  // reading the vacancy later mistakes it for something the helper got wrong.
  const SKIP_RATING_NO      = "applicant rating is No";
  const NOTE_NOT_PROCEEDING = "Not proceeding, applicant rating is No";
  const NOTE_ORDER = [NOTE_ATTACHED, NOTE_OFFERED, NOTE_SENT];   // forward only — a stage is never rewound
  const noteStamp  = ()=>{ const d=new Date(); return `${todayDMY()} ${String(d.getHours()).padStart(2,"0")}:${String(d.getMinutes()).padStart(2,"0")}`; };
  const noteLine   = status=>[NOTE_MARK,status,noteStamp()].join(NOTE_SEP);
  const noteIsOurs = t=>String(t==null?"":t).indexOf(NOTE_MARK)>=0;
  // Read the LAST line we wrote (attachments stack, so the newest marker line is the current state).
  function noteParse(text){
    const line=String(text==null?"":text).split(/[\r\n]+/).map(s=>s.trim()).filter(s=>s.indexOf(NOTE_MARK)===0).pop();
    if(!line) return null;
    const bits=line.split("|").map(s=>s.trim());
    const status=bits[1]||"";
    return { raw:line, status, ts:bits[2]||"", isError:/^Error:/i.test(status), stage:NOTE_ORDER.indexOf(status) };
  }
  // The stage gate. An applicant has no NEO record — and therefore no Application Note — until they
  // are attached, so a failure BEFORE that point cannot be written as a note: there is nothing to
  // write it on. (You can't have "no match in NEO" sitting against an applicant NEO doesn't have.)
  // Those failures stay in this browser's list, where they belong.
  function noteStatusFor(c){
    if(!c||!c.added) return null;
    if(c.sent)    return NOTE_SENT;
    if(c.skip&&c.note===SKIP_RATING_NO) return NOTE_NOT_PROCEEDING;
    if(c.skip&&c.note) return "Error: "+c.note;
    if(c.offered) return NOTE_OFFERED;
    return NOTE_ATTACHED;
  }
  // What still needs writing to NEO for this person: null when the note already says it.
  function notePending(c){ const want=noteStatusFor(c); if(!want) return null; return c.noteWritten===want?null:want; }
  function markNoteWritten(email,status){ const c=findCand(email); if(c){ c.noteWritten=status; c.noteTs=noteStamp(); logEv(email,"note",'wrote "'+status+'" to Application Notes'); save(); } }
  function markSent(email){ const c=findCand(email); if(c&&!c.sent){ c.sent=true; c.ts=nowISO(); logEv(email,"sent","offer sent by the approving manager"); save(); } }

  // ============ NEO page selectors ============
  // Pinned as Cheng confirms the real HTML; anything still null makes the helper HOLD and say what it
  // is waiting for, rather than guess and click the wrong thing. Text-matching fallbacks are used for
  // the ones NEO renders without a stable id.
  const SEL = {
    homeLink:        "#IRC_CM_VACANCY_SEARCH",   // confirmed — "2. Manage or Attach Applicant"
    // Application Notes is an attachment region: the per-row "Add" is an <a> whose onclick carries
    // event:'oaAddAttachment' and that row's AssignmentId. Row-relative on purpose — the id in the
    // markup is indexed (Attach_0_, Attach_1_ …), so a fixed id would break on page 2.
    notesAddLink:    "a[onclick*='oaAddAttachment']",   // confirmed — the Add icon in the row
    // Applicant rating. Same row-indexed id family as the email link, so it lines up with the row we
    // already found. Matched on title as well, because that survives a region rename.
    ratingSelect:    'select[id^="ApplicantQueryRegion:Qualified:"], select[title="Qualified"]',   // confirmed
    notesCell:       null,   // TODO: the cell that DISPLAYS an existing note in the row
    applicantLink:   null,   // TODO: the applicant's name link in the row (opens the Offers table)
    offersAction:    null,   // TODO: the action dropdown on the Offers table
    offersGo:        null,   // TODO: "Go" beside it
    offerSend:       null,   // TODO: the final "Send"
    attachTitle:     null,   // TODO: Title field on the Add Attachment page
    attachText:      null,   // TODO: the note text box on the Add Attachment page
    attachApply:     null    // TODO: "Apply" on the Add Attachment page
  };
  const selReady=keys=>keys.filter(k=>!SEL[k]);
  // Row-relative lookup: find the table row that carries this AssignmentId / email, then the control in it.
  const rowFor=email=>{ const e=emailNorm(email); if(!e) return null;
    return [...document.querySelectorAll("tr")].find(tr=>emailNorm(tr.textContent).indexOf(e)>=0)||null; };
  const notesAddIn=row=>row?row.querySelector(SEL.notesAddLink):null;

  // ---- Applicant rating ("Qualified") ----
  // A manager sets this to Yes or No on the applicant list. "No" means do not offer, so the helper
  // leaves that person alone: no offer created, and the watch tab refuses to send one.
  // The option VALUES are per-session encrypted tokens (NxIKMJpZ2 …) that change on every login, so
  // the rating is read from the visible TEXT of the selected option — never from the value.
  const ratingSelFor=(idx,row)=>
    (idx!=null && document.getElementById("ApplicantQueryRegion:Qualified:"+idx))
    || (row && row.querySelector(SEL.ratingSelect))
    || null;
  const ratingText=sel=>{ if(!sel) return ""; const o=sel.options[sel.selectedIndex]; return o?(o.textContent||"").trim():""; };
  const ratingIsNo=sel=>/^no$/i.test(ratingText(sel));

  // ============ "Watch and accept" — the approving manager's tab ============
  // A second tab showing the run as a plain table, for the person who approves and sends the offers.
  // It never touches NEO itself: it asks this tab to do the work and shows what came back. That way
  // there is only ever one thing driving NEO, and the manager can't accidentally double-send.
  //
  // Runs in a blank tab we write into, so it shares this origin and can read the same list. The code
  // below is shipped by stringifying the function — keep it plain ES5-ish and self-contained.
  function watcherApp(){
    var C=window.__NEOCFG||{}, LS="NEO_OD_STATE";
    var read=function(){ try{ return JSON.parse(localStorage.getItem(LS)||"{}"); }catch(e){ return {cands:[]}; } };
    var esc=function(s){ return String(s==null?"":s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;"); };
    var noteWanted=function(c){ if(!c||!c.added) return ""; if(c.sent) return C.sent;
      if(c.skip&&c.note===C.ratingNo) return C.notproc;
      if(c.skip&&c.note) return "Error: "+c.note; if(c.offered) return C.offered; return C.attached; };
    var bus=null; try{ bus=new BroadcastChannel("neo-od"); }catch(e){}
    var alive=0, pending={};
    // Say hello the moment this tab opens, so the NEO tab answers straight away. Without it the
    // manager would stare at "not responding" for a few seconds every time, which reads as broken.
    if(bus) try{ bus.postMessage({ev:"hello"}); }catch(e){}
    if(bus) bus.onmessage=function(m){ var d=m.data||{};
      if(d.ev==="state") draw();
      if(d.ev==="alive"){ var was=alive; alive=Date.now(); if(!was) draw(); }
      if(d.ev==="done"&&d.email){ delete pending[d.email]; draw(); }
      if(d.ev==="failed"&&d.email){ pending[d.email]="failed: "+(d.why||"couldn't do it"); draw(); } };
    window.addEventListener("storage",function(e){ if(e.key===LS) draw(); });

    var pill=function(on,txt,col){ return '<span style="display:inline-block;min-width:62px;text-align:center;padding:3px 9px;border-radius:999px;font-size:11px;font-weight:700;'+
      (on?('background:'+col+';color:#fff'):'background:#eef1f5;color:#7b8794')+'">'+esc(txt)+'</span>'; };

    function rows(st){
      var cs=(st.cands||[]);
      if(!cs.length) return '<tr><td colspan="8" style="padding:34px;text-align:center;color:#7b8794">No one on the list yet. Paste your candidates into the helper panel in the NEO tab and they will appear here.</td></tr>';
      return cs.map(function(c,i){
        var can = c.added && c.offered && !c.sent && !c.skip;
        var busy = pending[c.email];
        var act = c.sent ? '<span style="color:#15803d;font-weight:700;font-size:12px">Sent</span>'
          : c.skip ? '<span style="color:#7b8794;font-size:12px">'+esc(c.note===C.ratingNo?"Rated No — no offer":"Skipped")+'</span>'
          : busy ? '<span style="color:#b45309;font-weight:600;font-size:12px">'+esc(busy==="1"?"Working…":busy)+'</span>'
          : can ? '<button data-send="'+esc(c.email)+'" style="padding:7px 13px;background:#2563eb;color:#fff;border:0;border-radius:7px;font-weight:700;cursor:pointer;font-size:12px">Send offer</button>'
          : '<span style="color:#7b8794;font-size:12px">'+(c.added?"Offer not created yet":"Not attached yet")+'</span>';
        // Say what the note WILL say, not just that one is missing — the manager needs to know what
        // is about to be written against this person in NEO, where everyone else can read it.
        var note=c.noteWritten||"", want=noteWanted(c), noteCell;
        if(!note && !want)          noteCell = '<span style="color:#7b8794">&mdash;</span>';
        else if(!note)              noteCell = '<span style="color:#b45309">not written yet &mdash; &ldquo;'+esc(want)+'&rdquo; due</span>';
        else if(want&&note!==want)  noteCell = esc(note)+' <span style="color:#b45309">&rarr; &ldquo;'+esc(want)+'&rdquo; due</span>';
        else                        noteCell = esc(note);
        return '<tr style="border-top:1px solid #e6e9ee'+(c.skip?';background:#fafbfc':'')+'">'+
          '<td style="padding:9px 10px;color:#7b8794;font-variant-numeric:tabular-nums">'+(i+1)+'</td>'+
          '<td style="padding:9px 10px;font-family:ui-monospace,Menlo,Consolas,monospace;font-size:12.5px'+(c.skip?';text-decoration:line-through;color:#7b8794':'')+'">'+esc(c.email)+'</td>'+
          '<td style="padding:9px 10px">'+pill(c.added,c.added?"Yes":"No","#2563eb")+'</td>'+
          '<td style="padding:9px 10px">'+pill(c.offered,c.offered?"Yes":"No","#7c3aed")+'</td>'+
          '<td style="padding:9px 10px">'+pill(c.sent,c.sent?"Yes":"No","#15803d")+'</td>'+
          '<td style="padding:9px 10px;font-size:12px">'+noteCell+'</td>'+
          '<td style="padding:9px 10px;color:#7b8794;font-size:11.5px;white-space:nowrap">'+esc(c.noteTs||c.ts||"")+'</td>'+
          '<td style="padding:9px 10px;text-align:right;white-space:nowrap">'+act+'</td></tr>';
      }).join("");
    }

    function draw(){
      var st=read(), cs=st.cands||[];
      var n=function(f){ return cs.filter(f).length; };
      document.getElementById("sum").innerHTML =
        '<b>'+cs.length+'</b> on the list &middot; <b>'+n(function(c){return c.added;})+'</b> attached &middot; <b>'+
        n(function(c){return c.offered;})+'</b> offers created &middot; <b style="color:#15803d">'+n(function(c){return c.sent;})+
        '</b> sent &middot; '+n(function(c){return c.skip;})+' skipped';
      var link=(Date.now()-alive)<9000;
      document.getElementById("link").innerHTML = link
        ? '<span style="color:#15803d;font-weight:700">&#9679; NEO tab connected</span>'
        : '<span style="color:#b45309;font-weight:700">&#9679; NEO tab not responding</span> <span style="color:#7b8794">&mdash; keep the NEO tab open in this browser</span>';
      document.getElementById("tb").innerHTML = rows(st);
      [].forEach.call(document.querySelectorAll("[data-send]"), function(b){
        b.onclick=function(){
          var em=b.getAttribute("data-send");
          if(!confirm("Send the offer to "+em+"?\n\nThis sends a real offer from NEO. It cannot be un-sent.")) return;
          pending[em]="1"; draw();
          if(bus) bus.postMessage({cmd:"send-offer", email:em});
          setTimeout(function(){ if(pending[em]==="1"){ pending[em]="no answer from the NEO tab"; draw(); } }, 45000);
        };
      });
    }

    function tsv(){
      var st=read(), out=[["#","Email","Attached","Offer created","Offer sent","Application note","Last update"].join("\t")];
      (st.cands||[]).forEach(function(c,i){ out.push([i+1,c.email,c.added?"Yes":"No",c.offered?"Yes":"No",c.sent?"Yes":"No",c.noteWritten||"",c.noteTs||c.ts||""].join("\t")); });
      return out.join("\r\n");
    }
    document.getElementById("copy").onclick=function(){
      var t=tsv();
      if(navigator.clipboard&&navigator.clipboard.writeText) navigator.clipboard.writeText(t).then(function(){ alert("Copied. In Excel, click a cell and press Ctrl (or Cmd) + V."); },function(){ alert("Copying was blocked — use Download instead."); });
      else alert("Copying isn't available here — use Download instead.");
    };
    document.getElementById("dl").onclick=function(){
      var b=new Blob([tsv().replace(/\t/g,",")],{type:"text/csv"}), a=document.createElement("a");
      a.href=URL.createObjectURL(b); a.download="open-day-watch.csv"; document.body.appendChild(a); a.click(); a.remove();
    };
    draw(); setInterval(draw,2000);
  }

  const WATCH_DOC = cfg => '<!doctype html><html lang="en-AU"><head><meta charset="utf-8">'+
    '<title>NEO Open Day — watch and accept</title><style>'+
    'body{margin:0;background:#f5f6f8;color:#0f172a;font:13px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}'+
    '.wrap{max-width:1180px;margin:0 auto;padding:22px 20px 40px}h1{font-size:20px;margin:0 0 3px}'+
    '.sub{color:#5b6472;font-size:12.5px;margin:0 0 14px}'+
    '.bar{display:flex;gap:9px;align-items:center;flex-wrap:wrap;margin:0 0 12px}'+
    '.bar button{padding:8px 13px;background:#fff;color:#0f172a;border:1px solid #d7dce3;border-radius:8px;font-weight:600;cursor:pointer;font-size:12px}'+
    '.card{background:#fff;border:1px solid #e2e8f0;border-radius:13px;overflow:hidden}'+
    'table{width:100%;border-collapse:collapse}th{text-align:left;font-size:10.5px;letter-spacing:.05em;text-transform:uppercase;color:#7b8794;padding:11px 10px;background:#fafbfc}'+
    '.safe{background:#eff6ff;border:1px solid #bfdbfe;border-radius:10px;padding:10px 13px;font-size:12.5px;margin:0 0 14px}'+
    '</style></head><body><div class="wrap">'+
    '<h1>Watch and accept</h1><p class="sub">Open Day offers for <b>'+cfg.irc+'</b> &middot; helper v'+cfg.ver+'</p>'+
    '<div class="safe"><b>Sending happens in the NEO tab.</b> Keep it open in this browser. '+
    'Each <b>Send offer</b> here asks that tab to do <b>Send Offer &rsaquo; Go &rsaquo; Send</b> and then write the Application Note. Nothing is sent unless you press it.</div>'+
    '<div class="bar"><span id="link"></span><span style="flex:1"></span>'+
    '<button id="copy">Copy for Excel</button><button id="dl">Download</button></div>'+
    '<p id="sum" style="margin:0 0 10px;color:#5b6472;font-size:12.5px"></p>'+
    '<div class="card"><table><thead><tr><th>#</th><th>Email</th><th>Attached</th><th>Offer created</th><th>Offer sent</th>'+
    '<th>Application note</th><th>Last update</th><th style="text-align:right">Action</th></tr></thead><tbody id="tb"></tbody></table></div>'+
    '</div><script>window.__NEOCFG='+JSON.stringify(cfg)+';('+watcherApp.toString()+')();<\/script></body></html>';

  let watchWin=null;
  function openWatcher(){
    const cfg={ ver:VERSION, irc:activeIrc()||PF.activeIrc||"no vacancy chosen",
                attached:NOTE_ATTACHED, offered:NOTE_OFFERED, sent:NOTE_SENT, mark:NOTE_MARK,
                ratingNo:SKIP_RATING_NO, notproc:NOTE_NOT_PROCEEDING };
    try{
      watchWin=window.open("","neo-od-watch","width=1220,height=820");
      if(!watchWin){ hrToast("Your browser blocked the new tab. Allow pop-ups for NEO, then press Watch and accept again."); return; }
      watchWin.document.open(); watchWin.document.write(WATCH_DOC(cfg)); watchWin.document.close();
      watchWin.focus(); logEv("","watch","opened the watch and accept tab");
    }catch(e){ hrToast("Couldn't open the watch tab: "+e.message); }
  }
  // ---- "Send offer" requests coming from the watch tab ----
  // Every request lands here, in the NEO tab, and is checked against this browser's list before
  // anything happens. That keeps ONE thing driving NEO: the manager can press Send twice, or two
  // people can press it at once, and only one send can ever get through.
  const busSay = o => { try{ if(BUS) BUS.postMessage(o); }catch(e){} };
  const SEND_KEYS = ["applicantLink","offersAction","offersGo","offerSend"];
  function sendRefuse(email,why){ busSay({ev:"failed", email, why}); logEv(email,"send-held",why); hrToast("Not sent — "+why); }
  function sendOfferFor(email){
    const c=findCand(email);
    if(!c)         return sendRefuse(email,"that address isn't on this browser's list");
    if(c.sent)     return sendRefuse(email,"the offer has already been sent");
    if(c.skip)     return sendRefuse(email,"they are skipped ("+(c.note||"no reason recorded")+")");
    if(!c.added)   return sendRefuse(email,"they aren't attached to the vacancy yet");
    if(!c.offered) return sendRefuse(email,"their offer hasn't been created yet");
    // The applicant rating still rules. A "No" on the applicant list beats a press in the watch tab.
    const row=rowFor(c.email), rSel=row?ratingSelFor(null,row):null;
    if(rSel && ratingIsNo(rSel)){ skipCand(c.email,SKIP_RATING_NO); return sendRefuse(c.email,"their applicant rating is No"); }
    if(ST.send && ST.send.email && emailNorm(ST.send.email)!==emailNorm(c.email))
      return sendRefuse(c.email,"the helper is already sending "+ST.send.email+" — wait for that one to finish");
    const missing=selReady(SEND_KEYS);
    if(missing.length) return sendRefuse(c.email,
      "the helper hasn't been shown NEO's Send Offer controls yet, so it will not guess — send this one in NEO by hand (waiting on: "+missing.join(", ")+")");
    ST.send={email:c.email, stage:"open", tries:0, t:nowISO()}; save();
    logEv(c.email,"send-start","send requested from the watch and accept tab");
    run();
  }

  // Heartbeat + command handling. The watcher can only ASK; this tab decides whether to act, under
  // the same Master Safety rules as everything else.
  if(BUS){
    setInterval(()=>busSay({ev:"alive"}), 3000);
    BUS.onmessage=m=>{ const d=(m&&m.data)||{};
      if(d.ev==="hello") busSay({ev:"alive"});                       // answer a newly opened watch tab at once
      if(d.cmd==="send-offer"&&d.email) sendOfferFor(d.email); };
  }

  // ---------------- IRC profiles (per-IRC field templates, saved in-browser, exportable) ----------------
  const PLS="NEO_OD_PROFILES";
  const profBlank=()=>{ const o={}; TEMPLATE.forEach(f=>o[f.id]=f.def); return o; };
  const newProfile=()=>({label:"", blocked:"", disabled:false, askIrc:false, fields:profBlank()});
  const HEW1_KEY="HEW 1 (any IRC)";
  const seedHew1=()=>({label:"One size fits all — HEW 1", blocked:"", disabled:false, askIrc:true,
    fields:Object.assign(profBlank(),{OfferDetailsFlex7:"1.1",OfferDetailsFlex12:"623060",OfferDetailsFlex13:"0000000"})});
  const PF = (()=>{ try{ const p=JSON.parse(localStorage.getItem(PLS)||"null"); if(p&&p.irc&&Object.keys(p.irc).length) return p; }catch(e){}
    const seed={activeIrc:"IRC343002", irc:{}, v:2};
    seed.irc["IRC343002"]={label:"FDS Open Day — Grade Step 2.1", blocked:"", disabled:false, askIrc:false, fields:Object.assign(profBlank(),{OfferDetailsFlex7:"2.1",OfferDetailsFlex12:"362110",OfferDetailsFlex13:"0200467"})};
    seed.irc[HEW1_KEY]=seedHew1();
    return seed; })();
  const savePF=()=>{ try{localStorage.setItem(PLS,JSON.stringify(PF));}catch(e){} };
  // One-time upgrade of the old, never-live "IRC343402 — Grade Step 1.1" seed into the generic HEW 1
  // template. Only runs if it was left untouched, so anyone who edited it keeps their own version.
  (function migrateHew1(){ if(PF.v>=2) return;
    const old=PF.irc["IRC343402"];
    if(old && /not live yet/i.test(old.blocked||"") && !PF.irc[HEW1_KEY]){
      const n=seedHew1(); n.fields=old.fields||n.fields; PF.irc[HEW1_KEY]=n; delete PF.irc["IRC343402"];
      if(PF.activeIrc==="IRC343402") PF.activeIrc=HEW1_KEY;
    }
    PF.v=2; savePF(); })();
  if(!PF.irc[PF.activeIrc]) PF.activeIrc=Object.keys(PF.irc)[0]||"";
  const activeProfile=()=>PF.irc[PF.activeIrc]||null;

  // ---- "Always Ask" (one-size-fits-all) templates -----------------------------------------------
  // A template's key is normally the vacancy's IRC. Tick "Always Ask" and the key becomes just a NAME:
  // one set of field values you can point at any vacancy. The helper asks you for the real IRC the
  // moment you pick it in STEP 2, and remembers it until you change it. Duplicating one of these makes
  // an ordinary copy locked to a single IRC.
  const isAsk=p=>!!(p&&p.askIrc);
  const askIrcOf=key=>(PF.ask&&PF.ask.key===key)?(PF.ask.irc||""):"";
  const setAskIrc=(key,irc)=>{ PF.ask={key,irc:irc||""}; savePF(); };
  const normIrc=s=>{ s=(s||"").trim().toUpperCase().replace(/\s+/g,""); return /^\d+$/.test(s)?("IRC"+s):s; };
  // The IRC this run should actually use.
  const activeIrc=()=>{ const p=PF.irc[PF.activeIrc]; return isAsk(p)?askIrcOf(PF.activeIrc):PF.activeIrc; };
  const askPending=()=>{ const p=PF.irc[PF.activeIrc]; return isAsk(p)&&!askIrcOf(PF.activeIrc); };
  // Which template to fill the offer page with, for the vacancy NEO says we're on. An "Always Ask"
  // template only matches the IRC you gave it — never some other vacancy you happen to open.
  const profForIrc=irc=>{ const direct=PF.irc[irc];
    if(direct && !isAsk(direct)) return direct;
    const a=PF.irc[PF.activeIrc], ai=askIrcOf(PF.activeIrc);
    if(isAsk(a) && ai && norm(ai)===norm(irc)) return a;
    return direct||null; };
  // Ask which vacancy an "Always Ask" template is being used on. Cancel keeps whatever was set before.
  function promptAskIrc(key){
    const p=PF.irc[key]; if(!isAsk(p)) return true;
    const cur=askIrcOf(key);
    const v=prompt(`“${key}” can be used on any vacancy.\n\nWhich IRC is this run for?  (e.g. IRC343402)`, cur||"");
    if(v==null) return !!cur;
    const irc=normIrc(v);
    setAskIrc(key,irc);
    return !!irc;
  }
  const fieldVal=(prof,f)=> resolveVal(prof && prof.fields && (f.id in prof.fields) ? prof.fields[f.id] : f.def);
  const FIELDS=prof=>TEMPLATE.map(f=>({id:f.id,label:f.label,kind:f.kind,value:fieldVal(prof,f)})).filter(f=>f.value!==""&&f.value!=null);
  const previewText=prof=>{ const f=(prof&&prof.fields)||{}; return `Step ${f.OfferDetailsFlex7||"?"} · Org ${f.OfferDetailsFlex12||"?"} · Act ${f.OfferDetailsFlex13||"?"}`; };

  // ---------------- highlight (outline the element itself — no overlay boxes) ----------------
  const COLORS={change:"#16a34a",same:"#6b7280",warn:"#d97706",bad:"#dc2626",next:"#2563eb",fill:"#eab308"};
  // ---------------- UI theme (panel/editor CHROME only — NOT the field-highlight COLORS above) ----------------
  const THEMES={
    light:{ panel:"#ffffff", card:"#f6f7f8", border:"#e5e5ea", text:"#1d1d1f", muted:"#6b7280",
            input:"#ffffff", inputBorder:"#d1d5db", btnGrey:"#ececef", btnGreyTx:"#1d1d1f",
            segTrack:"#eeeef0", segText:"#3a3a3c", accent:"#2563eb",
            progress:"#f6f7f8", progressTx:"#1d1d1f", chipNeutral:"#6b7280", rowHi:"#eaf1fd",
            skipTx:"#b91c1c", danger:"#b91c1c", overlay:"rgba(15,23,42,.55)", varyBg:"#fef3c7", varyTx:"#92400e", varyBd:"#a16207" },
    dark:{  panel:"#1c1c1e", card:"#2c2c2e", border:"#38383a", text:"#ffffff", muted:"#9e9ea3",
            input:"#1c1c1e", inputBorder:"#48484a", btnGrey:"#3a3a3c", btnGreyTx:"#ffffff",
            segTrack:"#2c2c2e", segText:"#e5e5ea", accent:"#2563eb",
            progress:"#2c2c2e", progressTx:"#ffffff", chipNeutral:"#8e8e93", rowHi:"#253247",
            skipTx:"#f87171", danger:"#f87171", overlay:"rgba(4,8,16,.94)", varyBg:"#3f2d00", varyTx:"#eab308", varyBd:"#eab308" }
  };
  let currentTheme=(()=>{ try{ return localStorage.getItem("NEO_OD_THEME")==="dark"?"dark":"light"; }catch(e){ return "light"; } })();
  const TH=()=>THEMES[currentTheme];
  document.getElementById("neo-od-layer")?.remove();
  const layer=document.createElement("div"); layer.id="neo-od-layer";
  Object.assign(layer.style,{position:"fixed",inset:"0",pointerEvents:"none",zIndex:2147483000}); document.body.appendChild(layer);
  if(!document.getElementById("od-anim-style")){ const _st=document.createElement("style"); _st.id="od-anim-style"; _st.textContent="@keyframes od-pulse{0%,100%{box-shadow:0 0 0 0 rgba(37,99,235,.55)}50%{box-shadow:0 0 0 6px rgba(37,99,235,0)}}"; document.head.appendChild(_st); }
  function outlineField(el,color){ if(!el)return; el.style.setProperty("outline","2px solid "+color,"important"); el.style.setProperty("outline-offset","1px","important"); el.setAttribute("data-neo-outline","1"); }
  function clearOutlines(){ document.querySelectorAll('[data-neo-outline]').forEach(el=>{ el.style.removeProperty("outline"); el.style.removeProperty("outline-offset"); el.removeAttribute("data-neo-outline"); }); }
  let goEl=null, goLabel="";   // the current page's forward action (drives the Next Step button). Suppressed in Manual.
  const hi=(el,label)=>{ if(!el)return; outlineField(el,COLORS.next); goEl=el; goLabel=label; }; // goEl set in Manual too, so Next Step works; autoClick still no-ops in Manual
  const stepLabel=()=>/submit/i.test(goLabel)?"Submit":/finish/i.test(goLabel)?"Finish":"Next Step";
  // Show the Next/Submit button when NOT auto-advancing — or at the final Send while it's held (semi/manual).
  const canStep=()=>!!goEl && (!(ST.running&&(CFG.MODE==="auto"||CFG.MODE==="semi")) || (/submit/i.test(goLabel)&&CFG.MODE!=="auto"));
  // Semi + Full auto both auto-advance the ordinary steps; only Full auto (see hOfferReview) clicks the final Send.
  // Every automatic click and navigation is scheduled through later(), so it can be called off. Without
  // this, a timer armed one page ago still fired after the run had finished and navigated the browser
  // away — which is what was tearing the completion popup off the screen a second after it appeared.
  let AUTO_T=[];
  const later=fn=>{ const id=setTimeout(()=>{ AUTO_T=AUTO_T.filter(x=>x!==id); fn(); }, CFG.THROTTLE_MS); AUTO_T.push(id); return id; };
  const cancelAuto=()=>{ AUTO_T.forEach(clearTimeout); AUTO_T=[]; };
  const autoClick=el=>{ if(el && ST.running && (CFG.MODE==="auto"||CFG.MODE==="semi")) later(()=>{try{el.click();}catch(e){}}); };
  const autoHome=()=>{ if(ST.running && (CFG.MODE==="auto"||CFG.MODE==="semi")) later(goHome); };
  // The duplicate check reads NEO's applicant list and changes nothing there, so it drives itself
  // whether or not a run is going — but never in Manual, where you do every click yourself.
  const scanClick=el=>{ if(el && ST.scan && !isManual()) later(()=>{try{el.click();}catch(e){}}); };
  const scanHome=()=>{ if(ST.scan && !isManual()) later(goHome); };

  // Hold Shift to reveal the "Clear ALL candidate emails" button
  let shiftHeld=false, lastState={}, clearArm=false;
  const onShift=()=>{ if(document.getElementById("neo-od-panel")) render(lastState); };   // re-render so deck locks + Clear-ALL update live
  addEventListener("keydown",e=>{ if(e.key==="Shift"&&!shiftHeld){ shiftHeld=true; onShift(); } });
  addEventListener("keyup",e=>{ if(e.key==="Shift"){ shiftHeld=false; onShift(); } });

  // draggable panel position (remembered)
  let panelPos=(()=>{try{return JSON.parse(localStorage.getItem("NEO_OD_POS")||"null")}catch(e){return null}})();
  let minimised=(()=>{try{return localStorage.getItem("NEO_OD_MIN")==="1"}catch(e){return false}})();
  let masterSafety=(()=>{try{return localStorage.getItem("NEO_OD_SAFE")!=="0"}catch(e){return true}})();   // NEO_OD_SAFE — ON (true) unless exactly "0"
  // The completion popup used to be guarded by a page-local one-shot, so any navigation after it opened
  // killed it for good and it never came back. It is acknowledged in the saved state instead (ST.doneAck):
  // it stays until somebody presses Close, and it returns if the page reloads underneath it.
  let docked=(()=>{try{return localStorage.getItem("NEO_OD_DOCK")!=="0"}catch(e){return true}})();
  function makeDraggable(panel,handle){ if(!handle)return; handle.onmousedown=e=>{ if(e.target.closest("button")||e.target.id==="od-hidebar"||e.target.id==="od-theme"||e.target.closest("#od-theme"))return; e.preventDefault();
    const r=panel.getBoundingClientRect(), ox=e.clientX-r.left, oy=e.clientY-r.top;
    const mv=ev=>{ const l=Math.max(0,Math.min(ev.clientX-ox,innerWidth-60)), t=Math.max(0,Math.min(ev.clientY-oy,innerHeight-24)); panel.style.left=l+"px"; panel.style.top=t+"px"; panel.style.right="auto"; };
    const up=()=>{ document.removeEventListener("mousemove",mv); document.removeEventListener("mouseup",up); panelPos={left:panel.style.left,top:panel.style.top}; try{localStorage.setItem("NEO_OD_POS",JSON.stringify(panelPos));}catch(e){} };
    document.addEventListener("mousemove",mv); document.addEventListener("mouseup",up); }; }

  // hook the iRecruitment header so it's visible the script is attached + running
  function hookTitle(){ const t=[...document.querySelectorAll("span.x4i")].find(s=>/iRecruitment/i.test(s.textContent)); if(!t)return;
    let b=t.querySelector("#neo-od-badge"); if(!b){ b=document.createElement("span"); b.id="neo-od-badge"; b.style.cssText="margin-left:8px;font-size:11px;font-weight:700;padding:1px 7px;border-radius:4px;color:#fff;vertical-align:middle"; t.appendChild(b); }
    b.textContent=`● NEO helper v${VERSION} · ${ST.running?"RUNNING":"PAUSED"} · ${modeLabel()}`; b.style.background=ST.running?"#16a34a":"#2563eb"; }

  function flag11(){ let n=0;
    document.querySelectorAll("input:not([type=hidden]), select, textarea").forEach(el=>{ const v=el.tagName==="SELECT"?(el.options[el.selectedIndex]?.textContent||""):el.value; if(norm(v)==="1.1"){outlineField(el,COLORS.bad);n++;} });
    const w=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT,null),seen=new Set();
    while(w.nextNode()){ const el=w.currentNode.parentElement; if(!el||seen.has(el)||el.children.length)continue; if(el.closest("#neo-od-layer")||el.closest("#neo-od-panel"))continue; if(norm(el.textContent)!=="1.1")continue; seen.add(el); outlineField(el,COLORS.bad); n++; }
    return n; }

  // ---------------- Basic Details fill ----------------
  function applyField(f){ const el=document.getElementById(f.id); if(!el)return{status:"bad",changed:false};
    if(f.kind==="select"){ const before=el.options[el.selectedIndex]?el.options[el.selectedIndex].textContent:"";
      const opt=[...el.options].find(o=>norm(o.textContent)===norm(f.value))||[...el.options].find(o=>norm(o.textContent).includes(norm(f.value)));
      if(!opt)return{el,status:"warn",changed:false}; const ch=norm(before)!==norm(opt.textContent); el.value=opt.value; el.dispatchEvent(new Event("input",{bubbles:true})); el.dispatchEvent(new Event("change",{bubbles:true})); return{el,status:"ok",changed:ch}; }
    const before=el.value; nativeSet(el,f.value); el.dispatchEvent(new Event("input",{bubbles:true}));
    // LOV fields (Right to Work / Grade Step / Costing): fire change + blur so OAF runs its OWN inline validation
    // (the no-URL _LovInputVTF in the field's onchange) and populates the hidden id — like tabbing out. NOT the magnifier, so no popup/new tab.
    if(f.kind==="lov"){ el.dispatchEvent(new Event("change",{bubbles:true})); el.dispatchEvent(new Event("blur",{bubbles:false})); }
    return{el,status:"ok",changed:norm(before)!==norm(f.value)}; }

  // ---------------- page handlers (return state for the panel) ----------------
  function hHub(){
    const c=ensureCur(); if(!c) return {step:"Hub — idle", body:"No pending candidate. Import emails (STEP 1) or pick one below."};
    const IRC=activeIrc();
    if(!IRC) return {step:"Hub", cand:c.email,
      error: askPending()
        ? `“${esc(PF.activeIrc)}” works for any vacancy, so it needs the IRC — press <b>Set IRC</b> in STEP 2.`
        : "No IRC selected — pick one in STEP 2 (Fields)."};
    // Never attach somebody who is already on this vacancy. NEO's own applicant list is the authority:
    // if the duplicate check has seen them there, mark them attached and go straight to the offer.
    if(!c.added && rosHas(c.email)){ c.note=(c.note?c.note+"; ":"")+"already in this vacancy";
      markAdded(c.email,"already on the vacancy's applicant list — attach skipped"); }
    const step=targetStep(c);
    const ref=document.getElementById("FndVacancyName");
    const row=[...document.querySelectorAll("tr")].find(tr=>(tr.textContent||"").includes(IRC));
    if(!row){ if(ref && norm(ref.value)!==norm(IRC)){ nativeSet(ref,IRC); ref.dispatchEvent(new Event("input",{bubbles:true})); } const go=btnByText(/^go$/i); hi(go,`PRESS GO (search ${IRC})`); autoClick(go);
      return {step:"Hub — search", cand:c.email, irc:IRC, body:`Searching vacancy ${IRC} for <b>${step}</b>…`}; }
    // OAF requires the vacancy's Select-column radio chosen BEFORE View Applicants / actions.
    const vacA=[...document.querySelectorAll('a[id^="VacancySearchTable:VacancyNameResult:"]')].find(a=>norm(a.textContent)===norm(IRC));
    const vRow=(vacA&&vacA.closest("tr"))||row;
    const vIdx=vacA?vacA.id.split(":").pop():"0";
    const vRadio=document.getElementById("VacancySearchTable:FndSelectRadioButton:"+vIdx)||(vRow&&vRow.querySelector('input[type="radio"]'));
    if(!vRadio) return {step:"Hub", cand:c.email, irc:IRC, error:`Couldn't find ${IRC}'s Select radio in the results — check the search.`};
    if(!vRadio.checked){ vRadio.click(); }
    outlineField(vRadio,COLORS.change);
    if(step==="attach"){ const img=(vRow||row).querySelector('img[title="Add Applicant"],img[src*="assignperson"]')||document.querySelector('img[title="Add Applicant"],img[src*="assignperson"]'); const t=img?(img.closest("a,button")||img.parentElement||img):null;
      if(!t) return {step:"Hub — attach", cand:c.email, irc:IRC, error:`Couldn't find the Add Applicant icon in the ${IRC} row.`};
      hi(t,"ADD APPLICANT"); autoClick(t);
      return {step:"Hub — attach", cand:c.email, irc:IRC, body:`Vacancy selected — click <b>Add Applicant</b> to attach ${c.email}.`}; }
    if(step==="offer"){ const va=btnByText(/view applicants/i); hi(va,"VIEW APPLICANTS"); autoClick(va);
      return {step:"Hub — offer", cand:c.email, irc:IRC, body:`Vacancy selected — click <b>View Applicants</b> for ${c.email}'s offer.`}; }
    return {step:"Hub", cand:c.email, irc:IRC, body:`Candidate ${c.email} already done for this scope.`};
  }
  // ---- Duplicate check: read the vacancy's whole applicant list before anything is attached --------
  // It only reads. It sorts by Email once (so the pages hold still), then walks "Next 10" to the end,
  // collecting every address NEO already has on this vacancy. Anyone on your list who is already there
  // is marked Added=Y and goes straight to their offer, so nobody is attached twice.
  function hScan(pg){
    const irc=ST.scan.irc||rosKey()||"";
    const seen=()=>rosFor(irc).emails.length;
    if(pg==="VIEW_APPLICANTS"){
      harvestRoster();
      const srt=vaSortEmail();
      if(srt && !vaSorted() && (ST.scan.p||0)===0){ vaSortMark();
        hi(srt,"SORT BY EMAIL — pin the row order"); scanClick(srt);
        return {step:"Duplicate check", body:`Sorting ${esc(irc)}'s applicant list by email first, so no page gets read twice${isManual()?" — press <b>Email</b> at the top of the list.":"."}`}; }
      const nx=vaNextPage();
      if(nx && (ST.scan.p||0)<VA_MAX_PAGES){ ST.scan.p=(ST.scan.p||0)+1; save();
        hi(nx,"NEXT 10 — keep reading the list"); scanClick(nx);
        return {step:"Duplicate check", body:`Read page ${ST.scan.p} of ${esc(irc)}'s applicant list &mdash; <b>${seen()}</b> ${seen()===1?"person":"people"} so far. Nothing is being changed.`}; }
      // End of the list.
      rosComplete(true);
      const r=applyRoster(), total=seen();
      ST.scan=null; save();
      const back=homeLink(); hi(back,"MANAGE/ATTACH APPLICANT");
      if(ST.running) autoHome(); else cancelAuto();
      // Say what was worked out, in the order a person cares about: who is already attached, whose
      // offer already exists, and who NEO described in words the helper does not know.
      const bits=[];
      if(r.added)   bits.push(`<b>${r.added}</b> ${r.added===1?"is":"are"} already attached &mdash; marked <b>Added=Y</b>, so the attach step is skipped for them.`);
      if(r.offered) bits.push(`<b>${r.offered}</b> already ${r.offered===1?"has an offer":"have offers"} in NEO &mdash; marked <b>Offered=Y</b>, so no second offer is created.`);
      if(r.unknown) bits.push(`<b>${r.unknown}</b> ${r.unknown===1?"has a status":"have statuses"} the helper does not recognise &mdash; left for a person, and listed in the CSV. Nothing was assumed about them.`);
      // This goes in `note`, not `body`: the panel renders note/error and has never rendered body,
      // so a summary put there is written and then never seen by anybody.
      const summary=`Read all <b>${total}</b> ${total===1?"person":"people"} already on ${esc(irc)}. `+
        (bits.length ? bits.join(" ") : `None of your list is attached yet, so nothing changed.`);
      return {step:"Duplicate check — done", note:summary, body:summary};
    }
    if(pg==="HUB"){
      if(!irc){ ST.scan=null; save(); return {step:"Duplicate check", error:"No IRC selected — pick one in STEP 2, then check again."}; }
      const ref=document.getElementById("FndVacancyName");
      const row=[...document.querySelectorAll("tr")].find(tr=>(tr.textContent||"").includes(irc));
      if(!row){ if(ref && norm(ref.value)!==norm(irc)){ nativeSet(ref,irc); ref.dispatchEvent(new Event("input",{bubbles:true})); }
        const go=btnByText(/^go$/i); hi(go,`PRESS GO (search ${irc})`); scanClick(go);
        return {step:"Duplicate check", body:`Finding vacancy ${esc(irc)} so its applicant list can be read.`}; }
      const vacA=[...document.querySelectorAll('a[id^="VacancySearchTable:VacancyNameResult:"]')].find(a=>norm(a.textContent)===norm(irc));
      const vIdx=vacA?vacA.id.split(":").pop():"0";
      const vRow=(vacA&&vacA.closest("tr"))||row;
      const vRadio=document.getElementById("VacancySearchTable:FndSelectRadioButton:"+vIdx)||(vRow&&vRow.querySelector('input[type="radio"]'));
      if(vRadio && !vRadio.checked) vRadio.click();
      if(vRadio) outlineField(vRadio,COLORS.change);
      const va=btnByText(/view applicants/i);
      if(!va) return {step:"Duplicate check", error:`Couldn't find <b>View Applicants</b> on this page. Open it yourself and the check will carry on.`};
      hi(va,"VIEW APPLICANTS — read the list"); scanClick(va);
      return {step:"Duplicate check", body:`Opening ${esc(irc)}'s applicant list. This only reads &mdash; nothing is attached or sent.`};
    }
    const back=homeLink(); hi(back,"MANAGE/ATTACH APPLICANT"); scanHome();
    return {step:"Duplicate check", body:`Going back to <b>Manage or Attach Applicant</b> to read ${esc(irc)}'s applicant list.`};
  }
  function hSelectCand(){
    const c=ensureCur(); if(!c) return {step:"Select Candidate", body:"No current candidate."};
    const email=c.email, fe=document.getElementById("FndEmail");
    if(fe && norm(fe.value)!==norm(email)){ nativeSet(fe,email); fe.dispatchEvent(new Event("input",{bubbles:true})); const go=btnByText(/^go$/i); hi(go,"PRESS GO (search email)"); autoClick(go);
      return {step:"Select Candidate", cand:email, body:`Entered email — press <b>Go</b> to search.`}; }
    const radios=[...document.querySelectorAll('input[id*="CandidateSelect"]')].filter(vis);
    const noResults=/no results found/i.test(document.body.textContent||"");
    if(radios.length===1){ radios[0].click(); const nb=nextBtn(); hi(nb,"PRESS NEXT"); autoClick(nb);
      return {step:"Select Candidate", cand:email, body:`1 match — selected. Press <b>Next</b>.`}; }
    // "Moving on" has to actually move. Skipping only advances the pointer in the tracker — the browser
    // is still parked on this search page, so without sending it home Full auto sat here saying it had
    // moved on while nothing happened. goHome() falls back to the start URL if the breadcrumb is absent.
    if(radios.length>=2){ if(CFG.MODE==="auto"&&ST.running){ skipCand(email,"duplicate");
        hi(homeLink(),"MANAGE/ATTACH APPLICANT (next candidate)"); autoHome();
        return {step:"Select Candidate", cand:email, error:`${radios.length} matches — logged as DUPLICATE, moving on.`}; }
      return {step:"Select Candidate", cand:email, error:`${radios.length} matches — pick one manually, or use “Skip (duplicate)”.`, needSkip:"duplicate"}; }
    if(noResults){ if(CFG.MODE==="auto"&&ST.running){ skipCand(email,"no match");
        hi(homeLink(),"MANAGE/ATTACH APPLICANT (next candidate)"); autoHome();
        return {step:"Select Candidate", cand:email, error:`No match — logged as NO-MATCH, moving on.`}; }
      return {step:"Select Candidate", cand:email, error:`No match for ${email} — use “Skip (no match)”.`, needSkip:"no match"}; }
    const go=btnByText(/^go$/i); hi(go,"PRESS GO"); return {step:"Select Candidate", cand:email, body:`Press <b>Go</b> to search.`};
  }
  function hPass(name){ const nb=nextBtn(); hi(nb,"PRESS NEXT");
    const skip=CFG.SKIP_PASSTHROUGH||(CFG.MODE==="auto"&&ST.running); if(skip&&nb) later(()=>{try{nb.click();}catch(e){}});
    return {step:name, body:`No input needed. ${skip?"Auto-advancing…":"Press <b>Next Step</b>."}`}; }
  function hApplyReview(){ const f=document.getElementById("Submit_uixr"); hi(f,"PRESS FINISH"); autoClick(f);
    return {step:"Application Review (4/4)", body:`Attach step — press <b>Finish</b>.`}; }
  function hApplyConfirm(){ const c=curCand(); if(c) markAdded(c.email); const back=homeLink();
    const more = CFG.SCOPE!=="add";  // full still needs the offer; add-only moves to next candidate
    hi(back, more?"MANAGE/ATTACH APPLICANT (next: offer)":"MANAGE/ATTACH APPLICANT (next candidate)"); autoHome();
    return {step:"Attach confirmed", cand:c?c.email:"", body:`Marked <b>Added=Y</b>. ${more?"Next: create the offer":"Add-only — on to the next candidate"} — press <b>Next Step</b> to return.`}; }
  function hAlreadyApplied(){ const c=curCand(); if(c) markAdded(c.email); const back=homeLink();
    const more = CFG.SCOPE!=="add";
    hi(back, more?"HOME — go create the offer":"HOME — next candidate"); autoHome();
    return {step:"Already applied", cand:c?c.email:"", body:`Already applied — marked <b>Added=Y</b>. ${more?"Skipping the rest of attach; press <b>Next Step</b> to create the offer.":"Add-only — press <b>Next Step</b> for the next candidate."}`}; }
  function hViewApplicants(){ harvestRoster();   // free: every visit teaches the helper who is already here
    const c=ensureCur(); if(!c) return {step:"View Applicants", body:"No current candidate."};
    if(!c.added && /record saved successfully|thank you for submitting/i.test(document.body.textContent||"")) markAdded(c.email);
    const findEmailA=()=>[...document.querySelectorAll('a[id^="ApplicantQueryRegion:Email:"]')].find(a=>norm(a.textContent)===norm(c.email)||norm(a.getAttribute("title"))===norm(c.email));
    const emailA=findEmailA();
    if(!emailA){
      const g=vaGet(c.email), go=vaSearchGo(), nx=vaNextPage();
      // 1. Missing? Assume NEO is showing its cached list and make it search the database again.
      if(g.r<1 && go){
        const nb=vaNameBox(); if(nb && nb.value){ nativeSet(nb,""); nb.dispatchEvent(new Event("input",{bubbles:true})); }
        vaSet(c.email,{r:1,p:0}); hi(go,"PRESS GO — refresh NEO's applicant list"); autoClick(go);
        const say=`${esc(c.email)} isn't showing yet. NEO often displays an out-of-date list here, so the helper is <b>making it search again</b>${isManual()?" — press <b>Go</b>.":"."} Nothing is wrong.`;
        return {step:"View Applicants", cand:c.email, note:say, body:say};
      }
      // 1b. Before walking the pages, pin the order by sorting on Email — once per vacancy per session.
      // Without it OAF can hand the rows back in a different order on each postback, so somebody could
      // shuffle onto a page the helper has already been past and be reported as "not in this vacancy"
      // when they are in fact there. NEO sorts by raw character code, so uppercase addresses come first
      // (ABC…Z, then abc…z) — that is NEO's ordering, not a fault, and the helper does not depend on it.
      const srt=vaSortEmail();
      if(srt && !vaSorted() && (g.p||0)===0){
        vaSortMark(); vaSet(c.email,{r:g.r||1,p:0});
        hi(srt,"SORT BY EMAIL — pin the row order"); autoClick(srt);
        const say=`Sorting the applicant list by email so the pages stay in a fixed order while the helper looks for ${esc(c.email)}${isManual()?" — press <b>Email</b> at the top of the list.":"."}`;
        return {step:"View Applicants", cand:c.email, note:say, body:say};
      }
      // 2. Still missing? Walk the pages — ten rows a page, so a busy vacancy hides most of them.
      if(nx && (g.p||0)<VA_MAX_PAGES){
        vaSet(c.email,{r:g.r||1,p:(g.p||0)+1}); hi(nx,"NEXT PAGE of applicants"); autoClick(nx);
        const say=`Still looking for ${esc(c.email)} — checking page ${(g.p||0)+2} of the applicant list.`;
        return {step:"View Applicants", cand:c.email, note:say, body:say};
      }
      // 3. Genuinely not attached to this vacancy.
      vaClear(c.email);
      return {step:"View Applicants", cand:c.email,
        error:`${esc(c.email)} isn't in this vacancy's applicant list — the helper refreshed it${(g.p||0)?` and checked ${(g.p||0)+1} pages`:""} and they're still not there. Attach them first, or skip.`,
        needSkip:"not in list"};
    }
    vaClear(c.email);
    const idx=emailA.id.split(":").pop();
    // Applicant rating gate. If the manager has rated this person "No", stop here: no tick, no
    // Create Offer, nothing filled. This is checked BEFORE anything is clicked, on purpose.
    const rSel=ratingSelFor(idx,emailA.closest("tr"));
    if(ratingIsNo(rSel)){
      outlineField(rSel,COLORS.bad);
      if(!c.skip) skipCand(c.email,SKIP_RATING_NO);
      const back=homeLink(); hi(back,"MANAGE/ATTACH APPLICANT (next candidate)"); autoHome();
      return {step:"View Applicants — rated No", cand:c.email,
        note:`${esc(c.email)} is rated <b>No</b> on this vacancy, so no offer was created.`,
        body:`Applicant rating is <b>No</b> &mdash; skipped, nothing filled and no offer created. On to the next candidate.`};
    }
    // What NEO says about this person, read off the row before anything is ticked. Walking into
    // "an active offer exists" still works as a backstop, but it is an error to be unwound; this is
    // the same fact available a click earlier, for free, on the row we have already found.
    const sKind=statusKind(statusTextFor(idx)), sText=statusTextFor(idx);
    if(sKind==="offer" && !c.offered){
      markOffered(c.email);
      ST.cur=nextIncomplete(); if(ST.cur<0)ST.cur=null; ST.force=null; save();
      const back=homeLink(); hi(back,"MANAGE/ATTACH APPLICANT (next candidate)"); autoHome();
      return {step:"View Applicants — offer already there", cand:c.email,
        note:`${esc(c.email)} already has an offer in NEO.`,
        body:`NEO shows <b>${esc(sText)}</b> against ${esc(c.email)}, so their offer already exists. Marked <b>Offered=Y</b> and left untouched &mdash; on to the next candidate.`};
    }
    if(sKind==="unknown"){
      if(!c.skip) skipCand(c.email,`NEO status "${sText}" not recognised — check by hand`);
      const back=homeLink(); hi(back,"MANAGE/ATTACH APPLICANT (next candidate)"); autoHome();
      return {step:"View Applicants — status not recognised", cand:c.email,
        error:`NEO shows <b>${esc(sText||"(blank)")}</b> against ${esc(c.email)}. The helper has not been taught what that means, so it has done <b>nothing</b> and left them for a person. They are in the end-of-run CSV.`};
    }
    const cb=document.querySelector('input[name="ApplicantQueryRegion:selected:'+idx+'"]')||(emailA.closest("tr")&&emailA.closest("tr").querySelector('input[type=checkbox]'));
    if(cb&&!cb.checked){ cb.click(); } outlineField(cb||emailA,COLORS.change);
    const co=document.getElementById("CreateOfferSelection")||btnByText(/create offer/i); hi(co,"CREATE OFFER"); autoClick(co);
    return {step:"View Applicants", cand:c.email, body:`Ticked ${c.email} — press <b>Create Offer</b>.`}; }
  function hOfferBasic(){ const irc=(document.getElementById("VacancyName")?.textContent||"").trim(); const flagged=flag11();
    const prof=profForIrc(irc);
    if(prof && prof.blocked) return {step:"Offer 1/3 Basic", irc, error:`STOP — ${prof.blocked}. Nothing filled.`, flagged};
    if(!prof) return {step:"Offer 1/3 Basic", irc, error:`No template for "${irc||"(not found)"}". Add one in STEP 2 → Edit templates. Nothing filled.`, flagged};
    let changed=0,warn=0,bad=0;
    FIELDS(prof).forEach(f=>{ const r=applyField(f); if(!r.el){bad++;return;} const col=r.status==="bad"?COLORS.bad:r.status==="warn"?COLORS.warn:(r.changed?COLORS.fill:COLORS.same); outlineField(r.el,col); if(r.status==="warn")warn++; else if(r.changed)changed++; });
    const nb=nextBtn(); hi(nb,"PRESS NEXT"); autoClick(nb);
    const tail = isManual()?" Manual — verify, then press Next Step.":"";
    return {step:"Offer 1/3 Basic", irc, profLabel:prof.label, flagged, body:`<span style="color:${COLORS.fill}">${changed} filled (yellow)</span> · grey=already ok${warn||bad?` · <span style="color:${COLORS.warn}">${warn} check, ${bad} missing</span>`:""}. Confirm LOV descriptions populated.${tail}`};
  }
  function hOfferReview(){ const s=document.getElementById("HrSubmit_uixr"); hi(s,"SUBMIT (final)");
    // Only Full auto clicks the final Send. Semi-auto holds here so the operator makes the last click.
    if(CFG.MODE==="auto"&&ST.running) later(()=>{try{s.click();}catch(e){}});
    return {step:"Offer 3/3 Review", body: (CFG.MODE==="auto") ? `<b>Full auto</b> — submitting the offer…` : `Approvers pre-filled — press <b>Submit</b> to send the offer.`}; }
  function hOfferConfirm(){ const c=curCand(); if(c) markOffered(c.email); if(c){ ST.cur=nextIncomplete(); if(ST.cur<0)ST.cur=null; ST.force=null; save(); } const back=homeLink(); hi(back,"MANAGE/ATTACH APPLICANT (next candidate)"); autoHome();
    return {step:"Offer submitted", cand:c?c.email:"", body:`Marked <b>Offered=Y</b>. On to the next candidate — press <b>Next Step</b> to return.`}; }

  // OAF page identity lives in #_fwkAbsolutePageName (stable across sessions/tokens).
  const pageName=()=>{ const el=document.getElementById("_fwkAbsolutePageName"); return el?(el.value||"").split(":::")[0]:""; };
  function detect(){
    if(/already applied for this job/i.test(document.body.textContent||"")) return "ALREADY_APPLIED";
    const pg=pageName();
    if(pg.endsWith("/OfferNewBasicDetsPG")) return "OFFER_BASIC";
    if(pg.endsWith("/VacSrchPG"))           return "HUB";
    if(document.getElementById("FndEmail")) return "SELECT";
    if(document.getElementById("OfferDetailsFlex7")) return "OFFER_BASIC";
    if(document.getElementById("HrSubmit_uixr")) return "OFFER_REVIEW";
    if(document.getElementById("CreateOfferSelection")||/4vacsrchpg$/i.test(pg)||/View Applicants\s*:/i.test(document.body.textContent||"")) return "VIEW_APPLICANTS";
    if(document.getElementById("Submit_uixr")) return "APPLY_REVIEW";
    const h1=(document.querySelector("h1.x1f")?.textContent||"");
    if(/Compensation/i.test(h1)) return "OFFER_COMP";
    if(/submitting your application/i.test(document.body.textContent||"")) return "APPLY_CONFIRM";
    if(/Candidate Details/i.test(h1)) return "APPLY_CAND";
    if(/Additional Information/i.test(h1)) return "APPLY_ADDL";
    if(/Confirmation/i.test(h1)||/submitted for approval/i.test(document.body.textContent||"")) return "OFFER_CONFIRM";
    if(document.getElementById("FndVacancyName")) return "HUB";
    return "OTHER";
  }

  // A real OAF error box is anchored by errorl.gif — Oracle renders that icon ONLY inside an error
  // message box (never on confirmations/warnings, which use their own icons). The .x46 text class is
  // generic, so we read the message from the .x46 INSIDE the error box, not any .x46 on the page.
  function pageError(){
    const icon=[...document.querySelectorAll('img[src*="errorl.gif"]')].find(vis);
    if(!icon) return null;
    const box=icon.closest("td.x7e")||icon.closest(".x6a")?.parentElement||icon.closest("table")?.parentElement||icon.parentElement;
    let msg=(box&&box.querySelector&&box.querySelector(".x46")&&box.querySelector(".x46").textContent)||"";
    if(!msg){ const m=document.querySelector("td.x7e .x46")||document.querySelector(".x46"); msg=m?m.textContent:""; }
    msg=(msg||"").replace(/\s+/g," ").trim();
    return { msg: msg||"NEO reported an error on this page." };
  }

  // ================= View Applicants: make NEO re-read its applicant list =================
  // NEO keeps this vacancy's applicant list in a server-side cache (ApplicantsForVacancyAM.ApplicantListVO1).
  // Land on the page straight after attaching someone and it often re-renders the CACHED rows, so the person
  // you just added isn't listed — which is exactly why logging out and back in "fixes" it (that throws the
  // cache away). Re-running the page's own Search (Go) forces a fresh read from the database, and it also
  // resets the table to page 1 — so we never mistake "on a later page" for "not attached".
  const notOurs=el=>el&&!el.closest("#neo-od-layer");
  const vaSearchGo=()=>{
    // The Go button has no id. Its stable hook is the customizeSubmitButton token in its onclick —
    // on the real page exactly one visible button carries it, and it is Go.
    const bs=[...document.querySelectorAll('button,input[type=submit]')].filter(b=>vis(b)&&notOurs(b));
    return bs.find(b=>/^go$/i.test((b.textContent||b.value||"").trim()) && /customizeSubmitButton/.test(b.getAttribute("onclick")||""))
        || bs.find(b=>/customizeSubmitButton/.test(b.getAttribute("onclick")||""))
        || bs.find(b=>/^go$/i.test((b.textContent||b.value||"").trim()));
  };
  const vaNameBox=()=>document.getElementById("ApplicantName");
  // OAF record-set navigation renders as a link ("Next", "Next 10"). It can sit inside or just outside
  // the table region depending on skin, so search the region first, then the page.
  // Confirmed markup: <a onclick="_navBarSubmit('DefaultFormName','goto','ApplicantQueryRegion',1,…)"
  //                      class="x48">Next 10</a>  — the table shows ten rows a page.
  // Prefer the _navBarSubmit hook AND the word "Next" together: the hook alone would also match
  // "Previous 10", which would walk the helper backwards for ever.
  const vaNextPage=()=>{
    const txt=a=>/^next\b/i.test((a.textContent||"").trim())||/^next\b/i.test((a.getAttribute("title")||"").trim());
    const nav=a=>{ const o=a.getAttribute("onclick")||""; return /_navBarSubmit/.test(o)&&/'goto'/.test(o)&&/ApplicantQueryRegion/.test(o); };
    const all=[...document.querySelectorAll("a")].filter(a=>vis(a)&&notOurs(a));
    const reg=document.getElementById("ApplicantQueryRegion");
    const inReg=reg?[...reg.querySelectorAll("a")].filter(a=>vis(a)&&notOurs(a)):[];
    return all.find(a=>nav(a)&&txt(a)) || inReg.find(txt) || all.find(txt) || null;
  };
  // Confirmed markup: <a id="Apl4vacSrchQueryRNsortableHeader2"
  //   onclick="_tableSortSubmit('DefaultFormName',1,'sort','ApplicantQueryRegion','24dL0YHZK','ascending','ApplicantQueryRegion')"
  //   class="x2a">Email</a>
  // Sorting by email once, before the page-walk, pins the row order. Without it OAF can hand back the rows
  // in a different order on each postback, so somebody could shuffle onto a page the helper has already
  // been past and be reported as "not in this vacancy" when they are. NEO sorts by raw character code, so
  // uppercase addresses come before lowercase (ABC…Z then abc…z) — that is NEO's ordering, not a fault.
  // Clicked ONCE only (the header toggles direction), tracked per vacancy for the session.
  const vaSortEmail=()=>{
    const byId=document.getElementById("Apl4vacSrchQueryRNsortableHeader2");
    if(byId&&vis(byId)&&notOurs(byId)) return byId;
    return [...document.querySelectorAll("a")].find(a=>vis(a)&&notOurs(a)
      && /_tableSortSubmit/.test(a.getAttribute("onclick")||"")
      && /^email$/i.test((a.textContent||"").trim())) || null;
  };
  // Per-candidate attempt counters, so a refresh/page-walk can never loop. Session-scoped on purpose:
  // a fresh login starts clean.
  const VAK="NEO_OD_VA", VA_MAX_PAGES=25;
  const vaRead=()=>{ try{ return JSON.parse(sessionStorage.getItem(VAK)||"{}"); }catch(e){ return {}; } };
  const vaWrite=o=>{ try{ sessionStorage.setItem(VAK,JSON.stringify(o)); }catch(e){} };
  const vaId=email=>`${activeIrc()||PF.activeIrc||""}|${emailNorm(email)}`;
  const vaGet=email=>vaRead()[vaId(email)]||{r:0,p:0};
  const vaSet=(email,v)=>{ const o=vaRead(); o[vaId(email)]=v; vaWrite(o); };
  const vaClear=email=>{ const o=vaRead(); delete o[vaId(email)]; vaWrite(o); };
  // The Email header is a toggle: click it twice and the list flips back to descending. So the helper
  // records that it has sorted this vacancy once, for this session, and never touches the header again.
  const vaSortKey=()=>`sorted|${activeIrc()||PF.activeIrc||""}`;
  const vaSorted=()=>{ try{ return !!vaRead()[vaSortKey()]; }catch(e){ return false; } };
  const vaSortMark=()=>{ const o=vaRead(); o[vaSortKey()]=1; vaWrite(o); };

  // ---- Who is ALREADY on this vacancy ---------------------------------------------------------
  // The roster is read out of NEO's own View Applicants table — never guessed. If somebody is on that
  // list, they are attached, so the helper must not attach them a second time. Session-scoped: a fresh
  // login re-reads the truth from NEO rather than trusting yesterday's answer.
  const RK="NEO_OD_ROSTER";
  const rosRead=()=>{ try{ return JSON.parse(sessionStorage.getItem(RK)||"{}"); }catch(e){ return {}; } };
  const rosWrite=o=>{ try{ sessionStorage.setItem(RK,JSON.stringify(o)); }catch(e){} };
  const rosKey=()=>activeIrc()||PF.activeIrc||"";
  const rosFor=irc=>rosRead()[irc||rosKey()]||{emails:[],complete:false};
  const rosHas=(email,irc)=>rosFor(irc).emails.indexOf(emailNorm(email))>=0;
  const rosAdd=list=>{ const k=rosKey(); if(!k) return 0; const o=rosRead(), r=o[k]||{emails:[],complete:false}; let n=0;
    list.forEach(e=>{ const v=emailNorm(e); if(v&&r.emails.indexOf(v)<0){ r.emails.push(v); n++; } });
    o[k]=r; rosWrite(o); return n; };
  const rosComplete=v=>{ const k=rosKey(); if(!k) return; const o=rosRead(), r=o[k]||{emails:[],complete:false}; r.complete=!!v; o[k]=r; rosWrite(o); };
  // What NEO's Status column said about each person, kept beside the roster. Session-scoped like the
  // rest of it: a fresh login re-reads the truth from NEO rather than trusting yesterday's answer.
  const rosStatus=map=>{ const k=rosKey(); if(!k) return; const o=rosRead(), r=o[k]||{emails:[],complete:false};
    r.st=r.st||{}; Object.keys(map||{}).forEach(e=>{ if(map[e]) r.st[e]=map[e]; }); o[k]=r; rosWrite(o); };
  const rosStatusOf=(email,irc)=>(rosFor(irc).st||{})[emailNorm(email)]||"";
  const rosReset=()=>{ const k=rosKey(); if(!k) return; const o=rosRead(); delete o[k]; rosWrite(o); };
  const pageApplicantEmails=()=>[...document.querySelectorAll('a[id^="ApplicantQueryRegion:Email:"]')]
    .map(a=>emailNorm(a.textContent)||emailNorm(a.getAttribute("title"))).filter(e=>/@/.test(e));

  // ---- Reading progress back out of NEO ---------------------------------------------------------
  // Each applicant row carries a Status beside the email, in the same row-indexed family the helper
  // already reads. That column is how a run works out what it has already done without being told:
  // on the list at all means attached, and an offer showing against somebody means their offer exists.
  //
  // The vocabulary is NOT fully known. Two values have been seen on real pages, and iRecruitment has
  // others (accepted, rejected, withdrawn and so on) that nobody has captured yet. So this is an
  // ALLOW-LIST: only statuses we can actually vouch for are acted on, and anything unrecognised is
  // handed to a person rather than guessed at. Guessing "no offer" would create a second one.
  const ST_CLEAR = ["application received"];   // attached, no offer against them — safe to create one
  const ST_OFFER = ["offer extended"];         // an offer is already out and unanswered — do not create another
  // No status on the row is NOT the same fact as a status nobody recognises, and conflating the two
  // is how this stalls a whole run. Absent means the helper learned nothing here — so it behaves
  // exactly as it did before any of this existed, and NEO's own "an active offer exists" stays the
  // backstop. Unknown means NEO said something specific that the helper cannot interpret, which is
  // worth stopping for. Silence is not a claim.
  const statusKind = s => { const v=norm(s);
    if(!v) return "absent";
    if(ST_CLEAR.indexOf(v)>=0) return "clear";
    if(ST_OFFER.indexOf(v)>=0) return "offer";
    return "unknown"; };
  const statusTextFor = idx => { const el=document.getElementById("ApplicantQueryRegion:Status:"+idx);
    return el?(el.textContent||"").trim():""; };
  // email -> status text, for every row on this page.
  const pageApplicantStatus=()=>{ const out={};
    [...document.querySelectorAll('a[id^="ApplicantQueryRegion:Email:"]')].forEach(a=>{
      const e=emailNorm(a.textContent)||emailNorm(a.getAttribute("title")); if(!/@/.test(e)) return;
      out[e]=statusTextFor(a.id.split(":").pop()); });
    return out; };
  const harvestRoster=()=>{ rosStatus(pageApplicantStatus()); return rosAdd(pageApplicantEmails()); };
  // Mark everyone on your list who is already in NEO's applicant table as attached, so the attach step
  // is skipped and they go straight to their offer. Never un-marks anybody.
  function applyRoster(){ let n=0, off=0, unk=0;
    ST.cands.forEach(c=>{
      if(!c.added && !c.skip && rosHas(c.email)){ c.added=true; c.ts=nowISO();
        c.note=(c.note?c.note+"; ":"")+"already in this vacancy"; logEv(c.email,"added","already on the vacancy's applicant list — attach skipped"); n++; }
      // Work out the offer half the same way: from what NEO says, not from anything we remember.
      // Only ever forwards — this can mark somebody offered, never un-mark them. A wrong "not offered"
      // would create a second offer, so it is never inferred; only a status we recognise counts.
      if(!c.skip && rosHas(c.email)){
        const kind=statusKind(rosStatusOf(c.email));
        if(kind==="offer" && !c.offered){ c.offered=true; c.ts=nowISO();
          c.note=(c.note?c.note+"; ":"")+"offer already in NEO";
          logEv(c.email,"offered","NEO's applicant list already shows an offer — offer step skipped"); off++; }
        // A status nobody has taught the helper yet. Do not guess in either direction: hand it over.
        // This is how the real vocabulary gets learned, safely, instead of by a wrong assumption.
        else if(kind==="unknown" && !c.offered && !c.skip){
          skipCand(c.email,`NEO status "${rosStatusOf(c.email)}" not recognised — check by hand`);
          unk++; }
      } });
    if(n||off||unk) save();
    return {added:n, offered:off, unknown:unk, total:n+off}; }
  // Arm the duplicate check before anything is attached — but only when it would actually tell us
  // something new: there is a vacancy, this vacancy hasn't been read yet this session, and the run
  // involves attaching at all. It reads NEO's applicant list and changes nothing.
  function armScanIfNeeded(){
    if(CFG.SCOPE==="offer") return false;                 // offers only — nobody is being attached
    const irc=activeIrc()||PF.activeIrc||"";
    if(!irc || ST.scan || rosFor(irc).complete) return false;
    ST.scan={irc,p:0}; logEv("","scan",`checking who is already attached to ${irc} before attaching anyone`);
    return true; }

  // ================= IRC editor (full-page overlay) =================
  let ED=null, edKey=null;
  const cloneProfiles=()=>JSON.parse(JSON.stringify(PF));
  // NEO "Offer Basic Details" faithful layout — same field order / two columns / labels as the live
  // Create Offer page, so staff don't relearn. Read-only vacancy fields are shown greyed; only the
  // offer fields are editable. Descriptions under lookup fields echo NEO (e.g. 362110 → "FDS Marketing…").
  const DESCMAP={ "362110":"FDS Marketing & Promotion","623060":"DVCES Future Learner Attraction & Admissions","0200467":"FDS Domestic Recruitment","0000000":"Default","Existing work rights valid for duration of the appointment":"Candidate already has the right to work in Australia" };
  const NEO_LEFT=[
    {ctx:"Offer Status"},{ctx:"Position"},{ctx:"Manager/Supervisor"},{ctx:"Organization"},{ctx:"Job Family"},{ctx:"Grade"},{ctx:"Recruiter"},
    {id:"WorkHours",label:"Work hours per week",req:true},
    {id:"ProposedStartDate",label:"Proposed Start Date",req:true},
    {id:"OfferDetailsFlex0",label:"Proposed End Date"},
    {id:"OfferDetailsFlex1",label:"No. of Part Year weeks per year"},
    {id:"OfferDetailsFlex2",label:"Start Date of 1st Part Year Period"},
    {id:"OfferDetailsFlex3",label:"End Date of 1st Part Year Period"},
    {id:"OfferDetailsFlex4",label:"Reference Checks Attached on Review Page?",req:true,desc:true},
  ];
  const NEO_RIGHT=[
    {id:"OfferDetailsFlex5",label:"Right to Work Type",req:true,desc:true},
    {id:"OfferDetailsFlex6",label:"Restraint of Trade clause Required?",desc:true},
    {id:"OfferDetailsFlex7",label:"Grade Step (for Non SSG/SSS)",desc:true},
    {id:"OfferDetailsFlex8",label:"Probation period in months (N/A for casual appointments)",req:true,desc:true},
    {id:"OfferDetailsFlex9",label:"Reason for no Probation Period"},
    {id:"OfferDetailsFlex10",label:"Is appointment conditional on a PhD being awarded?",desc:true},
    {id:"OfferDetailsFlex11",label:"Amount provided for Relocation expenses"},
    {id:"OfferDetailsFlex12",label:"Costing Organisation Unit",req:true,desc:true},
    {id:"OfferDetailsFlex13",label:"Costing Activity",req:true,desc:true},
    {id:"OfferDetailsFlex14",label:"Additional Costing Information"},
    {id:"OfferDetailsFlex15",label:"Further Information and/or Working Days"},
    {ctx:"Employment Status"},
    {id:"AdditionalAssignmentDetailsDFF0",label:"Assignment Type"},
  ];
  const lovSVG=`<svg width="16" height="16" viewBox="0 0 16 16" style="vertical-align:middle;margin-left:4px" aria-hidden="true"><circle cx="6.5" cy="6.5" r="4.5" fill="none" stroke="#2563eb" stroke-width="1.6"/><line x1="10" y1="10" x2="14.5" y2="14.5" stroke="#2563eb" stroke-width="1.8"/></svg>`;
  const calSVG=`<svg width="16" height="16" viewBox="0 0 16 16" style="vertical-align:middle;margin-left:4px;opacity:.75" aria-hidden="true"><rect x="1.5" y="2.5" width="13" height="12" rx="1.5" fill="none" stroke="#2563eb" stroke-width="1.3"/><line x1="1.5" y1="5.5" x2="14.5" y2="5.5" stroke="#2563eb" stroke-width="1.3"/><line x1="4.5" y1="1" x2="4.5" y2="4" stroke="#2563eb" stroke-width="1.3"/><line x1="11.5" y1="1" x2="11.5" y2="4" stroke="#2563eb" stroke-width="1.3"/></svg>`;
  function neoRow(spec,f){
    const T=TH();
    if(spec.ctx) return `<tr><td style="text-align:right;vertical-align:top;padding:5px 10px 5px 0;width:48%;font-size:12px;color:${T.muted}">${esc(spec.ctx)}</td><td style="padding:5px 0"><span style="color:${T.muted};font-style:italic;font-size:12px">— set by the vacancy —</span></td></tr>`;
    const t=TMAP[spec.id]; const raw=(f && (spec.id in f))?f[spec.id]:t.def;
    const isAuto=spec.id==="ProposedStartDate"||spec.id==="OfferDetailsFlex0";
    const token=spec.id==="OfferDetailsFlex0"?"@eoy":"@today";
    const autoOn=isAuto && raw===token;
    const inp=(w,extra)=>`padding:5px 7px;background:${T.input};border:1px solid ${extra||T.inputBorder};border-radius:3px;color:${T.text};font-size:12px;width:${w}`;
    let field;
    if(t.opts){
      field=`<select data-fid="${spec.id}" style="${inp("auto")};min-width:150px">`+t.opts.map(o=>`<option value="${esc(o)}" ${norm(o)===norm(raw)?"selected":""}>${esc(o)}</option>`).join("")+`</select>`;
    } else if(isAuto){ const shown=autoOn?resolveVal(token):(raw||"");
      field=`<input data-fid="${spec.id}" value="${esc(shown)}" ${autoOn?"disabled":""} placeholder="dd-Mon-yyyy" style="${inp("108px")}">${calSVG}<label style="margin-left:6px;font-size:11px;color:${T.muted};white-space:nowrap"><input type="checkbox" data-auto="${spec.id}" ${autoOn?"checked":""}> auto</label>`;
    } else if(t.kind==="lov"){
      const lovSty=t.vary?`${inp("188px")};border:1.5px dashed ${T.varyBd}`:inp("188px");
      field=`<input data-fid="${spec.id}" value="${esc(raw||"")}" style="${lovSty}">${lovSVG}`;
    } else {
      field=`<input data-fid="${spec.id}" value="${esc(raw||"")}" style="${inp(t.kind==="date"?"108px":"208px")}">${t.kind==="date"?calSVG:""}`;
    }
    const star=spec.req?`<span style="color:${T.danger}">*&nbsp;</span>`:"";
    const dv=DESCMAP[resolveVal(raw)] || ((t.opts||t.kind==="lov")?resolveVal(raw):"");
    const descRow=(spec.desc&&dv)?`<tr><td></td><td style="padding:0 0 5px 0;color:${T.muted};font-size:11px">${esc(dv)}</td></tr>`:"";
    const varyTag=t.vary?` <span style="color:${T.muted};font-style:italic;font-weight:400;font-size:11px" title="You set this one for each vacancy">&middot; varies</span>`:"";
    return `<tr><td style="text-align:right;vertical-align:top;padding:6px 10px 3px 0;width:48%;font-size:12px;color:${T.text}">${star}${esc(spec.label)}${varyTag}</td><td style="padding:6px 0 3px 0;white-space:nowrap">${field}</td></tr>${descRow}`;
  }
  function edListHTML(){
    const T=TH();
    const keys=Object.keys(ED.irc);
    if(!keys.length) return `<div style="color:${T.muted};padding:10px;border:1px dashed ${T.border};border-radius:8px">No IRC templates yet. Press ＋ New IRC.</div>`;
    return keys.map(k=>{ const p=ED.irc[k],sel=k===edKey,f=p.fields||{};
      const statusBadge = p.blocked
        ? `<span style="background:#dc2626;color:#fff;font-size:9px;font-weight:700;border-radius:4px;padding:1px 5px">BLOCKED</span>`
        : (p.disabled ? "" : `<span style="background:#065f46;color:#d1fae5;font-size:9px;font-weight:700;border-radius:4px;padding:1px 5px">READY</span>`);
      const activeBadge = k===ED.activeIrc ? `<span style="background:#2563eb;color:#fff;font-size:9px;font-weight:700;border-radius:4px;padding:1px 5px">ACTIVE</span>` : "";
      const hiddenBadge = p.disabled ? `<span style="background:${T.muted};color:${T.panel};font-size:9px;font-weight:700;border-radius:4px;padding:1px 5px">HIDDEN</span>` : "";
      const askBadge = p.askIrc ? `<span title="Works on any vacancy — the helper asks you for the IRC" style="background:${T.varyBg};color:${T.varyTx};border:1px solid ${T.varyBd};font-size:9px;font-weight:700;border-radius:4px;padding:0 5px">ASKS FOR IRC</span>` : "";
      return `<div data-edk="${esc(k)}" style="border:1px solid ${sel?T.accent:T.border};background:${sel?T.rowHi:T.card};border-radius:8px;padding:9px 10px;margin-bottom:7px;cursor:pointer;${p.disabled?"opacity:.6;":""}">
        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap"><b style="font-family:ui-monospace,monospace">${esc(k)||"(no code)"}</b>${statusBadge}${activeBadge}${hiddenBadge}${askBadge}</div>
        <div style="font-size:11px;margin-top:3px">${esc(p.label)||`<span style="color:${T.muted}">(no label)</span>`}</div>
        <div style="color:${T.muted};font-size:10.5px;font-family:ui-monospace,monospace;margin-top:2px">${esc(previewText(p))}</div>
      </div>`; }).join("");
  }
  function edFormHTML(){
    const T=TH();
    if(!edKey||!ED.irc[edKey]) return `<div style="color:${T.muted};padding:24px;border:1px dashed ${T.border};border-radius:10px;text-align:center">Select an IRC on the left, or press ＋ New IRC.</div>`;
    const p=ED.irc[edKey],f=p.fields||{};
    const head=`<div style="border:1px solid ${T.border};border-radius:10px;padding:12px;margin-bottom:12px;background:${T.card}">
      <div style="display:flex;gap:10px;flex-wrap:wrap">
        <div style="flex:1;min-width:180px">
          <label style="display:block">IRC Reference Number<br><input id="od-ed-code" value="${esc(edKey)}" style="width:100%;margin-top:3px;padding:8px;background:${T.input};border:1px solid ${T.inputBorder};border-radius:6px;color:${T.text};font-family:ui-monospace,monospace"></label>
          <label style="display:flex;align-items:center;gap:6px;font-size:12px;color:${T.text};cursor:pointer;margin-top:6px" title="Use these field values on any vacancy — the helper asks you for the IRC when you pick this template"><input type="checkbox" id="od-ed-askirc" ${p.askIrc?"checked":""}> Always Ask for the IRC</label>
          <div id="od-ed-ask-note" style="display:${p.askIrc?"block":"none"};margin-top:4px;font-size:11px;color:${T.varyTx};background:${T.varyBg};border:1px dashed ${T.varyBd};border-radius:6px;padding:6px 8px">The reference above is just a <b>name</b> for this template. You'll be asked for the real IRC each time you pick it in STEP&nbsp;2. <b>Duplicate</b> makes an ordinary copy locked to one IRC.</div>
        </div>
        <label style="flex:2;min-width:200px">Label (your name for it)<br><input id="od-ed-label" value="${esc(p.label||"")}" style="width:100%;margin-top:3px;padding:8px;background:${T.input};border:1px solid ${T.inputBorder};border-radius:6px;color:${T.text}"></label>
      </div>
      <div style="display:flex;gap:18px;flex-wrap:wrap;margin-top:10px;align-items:center">
        <label style="display:flex;align-items:center;gap:6px;font-size:12px;color:${T.text};cursor:pointer" title="Hide this IRC from the STEP 2 dropdown (it stays here so you can turn it back on)"><input type="checkbox" id="od-ed-disable" ${p.disabled?"checked":""}> Disable (hide from list)</label>
        <label style="display:flex;align-items:center;gap:6px;font-size:12px;color:${T.text};cursor:pointer" title="Refuse to fill this IRC — the script stops on the offer page"><input type="checkbox" id="od-ed-prevent" ${p.blocked?"checked":""}> Prevent Use (do not fill)</label>
      </div>
      <div id="od-ed-reason-wrap" style="margin-top:8px;display:${p.blocked?"block":"none"}">
        <label style="display:block;font-size:12px;color:${T.muted}">Reason to show when stopped<br><input id="od-ed-reason" value="${esc(p.blocked||"")}" placeholder="e.g. vacancy not live yet" style="width:100%;margin-top:3px;padding:8px;background:${T.input};border:1px solid ${T.inputBorder};border-radius:6px;color:${T.text}"></label>
      </div>
      <input type="hidden" id="od-ed-blocked" value="${esc(p.blocked||"")}">
      <div style="margin-top:12px;display:flex;gap:8px;align-items:center;flex-wrap:wrap">
        ${edKey===ED.activeIrc
          ? `<button id="ed-use" disabled title="This IRC is the active one the helper fills" style="padding:8px 14px;background:transparent;color:${T.accent};border:1.5px solid ${T.accent};border-radius:6px;font-weight:700;cursor:default">&#9679; In use</button>`
          : `<button id="ed-use" title="Make this the IRC the helper fills (only one can be active)" style="padding:8px 14px;background:${T.btnGrey};color:${T.btnGreyTx};border:0;border-radius:6px;font-weight:600;cursor:pointer">&#9711; Use this IRC</button>`}
        <button id="ed-dup" title="Copy this template to a new IRC reference number" style="padding:8px 14px;background:${T.btnGrey};color:${T.btnGreyTx};border:0;border-radius:6px;font-weight:600;cursor:pointer">Duplicate</button>
        <span style="flex:1"></span>
        <button id="ed-del" style="padding:8px 14px;background:transparent;color:${T.danger};border:1px solid ${T.danger};border-radius:6px;font-weight:600;cursor:pointer">Delete this IRC</button>
      </div>
    </div>`;
    const train=`<div style="display:flex;gap:8px;align-items:center;font-size:12px;margin:2px 2px 10px;color:${T.muted}"><span style="font-weight:800;color:${T.text}">Enter Basic Details</span><span>&rsaquo;</span><span>Enter Compensation</span><span>&rsaquo;</span><span>Review</span></div>`;
    const bar=`<div style="background:${currentTheme==="light"?"linear-gradient(180deg,#eef2f7,#dbe3ee)":T.card};border:1px solid ${T.border};border-radius:5px;padding:7px 11px;font-weight:800;font-size:13px;margin-bottom:8px;color:${currentTheme==="light"?"#1e3a5f":T.text}">Offer Basic Details</div>`;
    const req=`<div style="font-size:11px;color:${T.muted};margin-bottom:8px"><span style="color:${T.danger}">*</span> required field &middot; fields tagged <i>&middot; varies</i> (with a <b style="color:${T.varyBd}">dashed amber outline</b>) change per vacancy &mdash; set them each time</div>`;
    const cols=`<div style="display:flex;gap:22px;flex-wrap:wrap">
      <div style="flex:1;min-width:340px"><table style="width:100%;border-collapse:collapse">${NEO_LEFT.map(s=>neoRow(s,f)).join("")}</table></div>
      <div style="flex:1;min-width:340px"><table style="width:100%;border-collapse:collapse">${NEO_RIGHT.map(s=>neoRow(s,f)).join("")}</table></div>
    </div>`;
    return head+`<div style="background:${T.panel};border:1px solid ${T.border};border-radius:10px;padding:14px 16px">`+train+bar+req+cols+`</div>`;
  }
  function edToast(root,msg){ const t=document.createElement("div"); t.textContent=msg; Object.assign(t.style,{position:"fixed",bottom:"26px",left:"50%",transform:"translateX(-50%)",background:"#16a34a",color:"#fff",padding:"10px 18px",borderRadius:"8px",fontWeight:"700",zIndex:2147483040,boxShadow:"0 6px 20px rgba(0,0,0,.45)"}); (root||document.body).appendChild(t); setTimeout(()=>t.remove(),1500); }
  function readForm(root){ if(!edKey||!ED.irc[edKey])return; root=root||document.getElementById("od-editor"); if(!root)return;
    const prof=ED.irc[edKey];
    const labelEl=root.querySelector("#od-ed-label"), codeEl=root.querySelector("#od-ed-code");
    const disableEl=root.querySelector("#od-ed-disable"), preventEl=root.querySelector("#od-ed-prevent"), reasonEl=root.querySelector("#od-ed-reason"), blockedEl=root.querySelector("#od-ed-blocked");
    const askEl=root.querySelector("#od-ed-askirc");
    if(labelEl)prof.label=labelEl.value.trim();
    if(askEl)prof.askIrc=!!askEl.checked;
    if(disableEl)prof.disabled=!!disableEl.checked;
    if(preventEl){ prof.blocked = preventEl.checked ? ((reasonEl&&reasonEl.value.trim()) || "Prevented — do not use") : ""; }
    else if(blockedEl){ prof.blocked=blockedEl.value.trim(); }   // legacy fallback when the toggle isn't present
    TEMPLATE.forEach(t=>{ const inp=root.querySelector('[data-fid="'+t.id+'"]'); if(!inp)return; const auto=root.querySelector('[data-auto="'+t.id+'"]');
      prof.fields[t.id]=(auto&&auto.checked)?(t.id==="OfferDetailsFlex0"?"@eoy":"@today"):inp.value; });
    const newKey=codeEl?codeEl.value.trim():edKey;
    if(newKey && newKey!==edKey && !ED.irc[newKey]){ ED.irc[newKey]=prof; delete ED.irc[edKey]; if(ED.activeIrc===edKey)ED.activeIrc=newKey; edKey=newKey; }
  }
  function openEditor(){
    ED=cloneProfiles(); edKey=(ED.activeIrc&&ED.irc[ED.activeIrc])?ED.activeIrc:(Object.keys(ED.irc)[0]||null);
    const T=TH();
    document.getElementById("od-editor")?.remove();
    const o=document.createElement("div"); o.id="od-editor";
    Object.assign(o.style,{position:"fixed",inset:"0",zIndex:2147483020,background:T.overlay,overflow:"auto",font:"13px/1.45 system-ui,sans-serif",color:T.text});
    o.innerHTML=`
      <div style="max-width:1180px;margin:0 auto;padding:16px">
        <div style="position:sticky;top:0;z-index:2;display:flex;align-items:center;gap:10px;background:${T.panel};padding:12px 14px;border:1px solid ${T.border};border-radius:10px;margin-bottom:14px;box-shadow:0 8px 30px rgba(0,0,0,.5)">
          <div style="flex:1"><div style="font-weight:800;font-size:16px">IRC Templates — Field Editor</div><div style="color:${T.muted};font-size:11px">Same layout as the NEO Create Offer page · saved in this browser · Export to share · Support: <a href="mailto:Dacheng.gu@uts.edu.au?subject=NEO%20Open%20Day%20helper" style="color:${T.accent};text-decoration:none">Dacheng.gu@uts.edu.au</a></div></div>
          <button id="ed-save" style="padding:10px 18px;background:${T.accent};color:#fff;border:0;border-radius:8px;font-weight:600;font-size:15px;cursor:pointer">Save</button>
          <button id="ed-close" style="padding:10px 14px;background:${T.btnGrey};color:${T.btnGreyTx};border:0;border-radius:8px;font-weight:700;cursor:pointer">Close</button>
        </div>
        <div style="display:flex;gap:14px;align-items:flex-start">
          <div style="width:270px;flex:none">
            <div style="display:flex;gap:6px;margin-bottom:8px">
              <button id="ed-new" style="flex:1;padding:9px;background:${T.btnGrey};color:${T.btnGreyTx};border:0;border-radius:7px;font-weight:600;cursor:pointer">＋ New IRC</button>
              <button id="ed-import" title="Paste a shared config to load it" style="padding:9px 11px;background:${T.btnGrey};color:${T.btnGreyTx};border:0;border-radius:7px;font-weight:700;cursor:pointer">Import</button>
              <button id="ed-export" title="Download the config to share on SharePoint" style="padding:9px 11px;background:${T.btnGrey};color:${T.btnGreyTx};border:0;border-radius:7px;font-weight:700;cursor:pointer">Export</button>
            </div>
            <div id="ed-list">${edListHTML()}</div>
          </div>
          <div id="od-ed-form" style="flex:1;min-width:0;display:flex;flex-direction:column;gap:8px">${edFormHTML()}</div>
        </div>
        <div style="text-align:center;margin:16px 0 24px"><button id="ed-save2" style="padding:12px 30px;background:${T.accent};color:#fff;border:0;border-radius:10px;font-weight:600;font-size:16px;cursor:pointer">Save all templates</button></div>
      </div>`;
    document.body.appendChild(o);
    const rl=()=>{ o.querySelector("#ed-list").innerHTML=edListHTML(); bindList(); };
    const rf=()=>{ o.querySelector("#od-ed-form").innerHTML=edFormHTML(); bindForm(); };
    function bindList(){ o.querySelectorAll("[data-edk]").forEach(el=>el.onclick=()=>{ readForm(o); edKey=el.getAttribute("data-edk"); rl(); rf(); }); }
    function bindForm(){ const del=o.querySelector("#ed-del"); if(del)del.onclick=()=>{ if(edKey&&confirm("Delete IRC "+edKey+"?")){ delete ED.irc[edKey]; if(ED.activeIrc===edKey)ED.activeIrc=Object.keys(ED.irc)[0]||""; edKey=Object.keys(ED.irc)[0]||null; rl(); rf(); } };
      o.querySelectorAll("[data-auto]").forEach(cb=>cb.onchange=()=>{ const fid=cb.getAttribute("data-auto"),inp=o.querySelector('[data-fid="'+fid+'"]'); if(!inp)return; if(cb.checked){ inp.disabled=true; inp.value=resolveVal(fid==="OfferDetailsFlex0"?"@eoy":"@today"); } else { inp.disabled=false; inp.value=""; inp.focus(); } });
      const dup=o.querySelector("#ed-dup"); if(dup)dup.onclick=()=>{ if(!edKey||!ED.irc[edKey])return; readForm(o);
        const src=ED.irc[edKey], wasAsk=isAsk(src);
        // A copy is always locked to one vacancy — that is the point of duplicating a "one size fits all" template.
        const ask=wasAsk?"\n\nThe copy is locked to this one IRC — it won't ask again.":"";
        const code=normIrc(prompt("New IRC reference number for the copy (e.g. IRC343402):","")||""); if(!code)return;
        if(ED.irc[code]){ alert("IRC "+code+" already exists — pick a different reference."); return; }
        const label=(prompt("Label for the copy:"+ask, (src.label?src.label+(wasAsk?" — "+code:" (copy)"):""))||"").trim();
        const copy=newProfile(); copy.fields=JSON.parse(JSON.stringify(src.fields||{})); copy.label=label; copy.askIrc=false;
        ED.irc[code]=copy; edKey=code; rl(); rf(); };
      const use=o.querySelector("#ed-use"); if(use)use.onclick=()=>{ if(!edKey||!ED.irc[edKey])return; readForm(o);
        ED.irc[edKey].disabled=false; ED.activeIrc=edKey; rl(); rf(); };
      const prevent=o.querySelector("#od-ed-prevent"); if(prevent)prevent.onchange=()=>{ const w=o.querySelector("#od-ed-reason-wrap"),r=o.querySelector("#od-ed-reason");
        if(w)w.style.display=prevent.checked?"block":"none"; if(prevent.checked&&r)r.focus();
        if(ED.irc[edKey])ED.irc[edKey].blocked=prevent.checked?((r&&r.value.trim())||"Prevented — do not use"):""; rl(); };
      const disable=o.querySelector("#od-ed-disable"); if(disable)disable.onchange=()=>{ if(ED.irc[edKey])ED.irc[edKey].disabled=!!disable.checked;
        if(disable.checked && ED.activeIrc===edKey){ const fe=Object.keys(ED.irc).find(k=>!ED.irc[k].disabled); ED.activeIrc=fe||ED.activeIrc; }
        rl(); };
      const askcb=o.querySelector("#od-ed-askirc"); if(askcb)askcb.onchange=()=>{ const n=o.querySelector("#od-ed-ask-note");
        if(n)n.style.display=askcb.checked?"block":"none";
        if(ED.irc[edKey])ED.irc[edKey].askIrc=!!askcb.checked; rl(); }; }
    bindList(); bindForm();
    o.querySelector("#ed-new").onclick=()=>{ readForm(o); const code=(prompt("New IRC reference number (e.g. IRC343xxx):","")||"").trim(); if(!code)return; if(!ED.irc[code])ED.irc[code]=newProfile(); edKey=code; rl(); rf(); };
    o.querySelector("#ed-export").onclick=()=>{ readForm(o); download("NEO-IRC-profiles.json", JSON.stringify(ED,null,2), "application/json"); };
    o.querySelector("#ed-import").onclick=()=>{ const t=prompt("Paste config JSON (from an exported file):",""); if(t==null)return; try{ const j=JSON.parse(t); if(j&&j.irc){ ED.irc=j.irc; if(j.activeIrc)ED.activeIrc=j.activeIrc; edKey=ED.irc[ED.activeIrc]?ED.activeIrc:(Object.keys(ED.irc)[0]||null); rl(); rf(); alert("Imported "+Object.keys(ED.irc).length+" IRC template(s). Press Save to keep."); } else alert("That doesn't look like a NEO IRC config (no 'irc')."); }catch(e){ alert("Couldn't parse JSON: "+e.message); } };
    const doSave=()=>{ readForm(o); PF.irc=ED.irc;
      // adopt the editor's chosen active IRC ("Use this IRC" sets ED.activeIrc); never leave the active pointer on a hidden IRC
      let act=(ED.activeIrc&&ED.irc[ED.activeIrc])?ED.activeIrc:((PF.activeIrc&&ED.irc[PF.activeIrc])?PF.activeIrc:(Object.keys(ED.irc)[0]||""));
      if(ED.irc[act]&&ED.irc[act].disabled){ const fe=Object.keys(ED.irc).find(k=>!ED.irc[k].disabled); if(fe)act=fe; }
      PF.activeIrc=act; savePF(); edToast(o,"Saved"); };
    o.querySelector("#ed-save").onclick=doSave;
    o.querySelector("#ed-save2").onclick=doSave;
    o.querySelector("#ed-close").onclick=()=>{ o.remove(); run(); };
  }

  // ================= Candidate sheet — the list as an editable, live spreadsheet =================
  // Everything typed or ticked here writes straight into the same tracker the run uses, so the panel,
  // the CSV export and the run itself all see it at once. This overlay deliberately never calls run():
  // it can save and redraw, but it can never click a button on the NEO page.
  const emailsIn=t=>(String(t||"").match(/[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/g)||[]);
  const isEmail=s=>/^[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}$/.test(String(s||"").trim());
  const SHEET_FILTERS=[["all","All"],["pending","Pending"],["attached","Attached"],["done","Done"],["errors","Skipped"]];
  let sheetFilter="all", sheetNew=[], sheetTimer=null, sheetSigLast="", sheetUndo=null;
  const sheetMatch=c=> sheetFilter==="pending"  ? (!c.skip&&!isDone(c))
                     : sheetFilter==="attached" ? (c.added&&!c.offered&&!c.skip)
                     : sheetFilter==="done"     ? (c.added&&c.offered)
                     : sheetFilter==="errors"   ? !!c.skip : true;
  // Signature of everything the sheet shows — the live refresh redraws only when this actually changes.
  const sheetSig=()=>ST.cands.map(c=>`${emailNorm(c.email)}|${c.added?1:0}${c.offered?1:0}${c.skip?1:0}|${c.note||""}`).join("\n")+"|"+ST.cur;
  const sheetStats=()=>({ total:ST.cands.length,
    done:ST.cands.filter(c=>c.added&&c.offered).length,
    att:ST.cands.filter(c=>c.added&&!c.offered&&!c.skip).length,
    pend:ST.cands.filter(c=>!c.skip&&!isDone(c)).length,
    skp:ST.cands.filter(c=>c.skip).length });
  // The header used to read "Offer sent" over a column carrying c.offered — the offer had only been
  // CREATED, not sent, and c.sent never appeared in this export at all. A manager reading the pasted
  // sheet would see "Offer sent = Y" for someone whose offer was still sitting unsent.
  function sheetTSV(){ const rows=[["Email","Attached","Offer created","Offer sent","Progress","Status","Last updated","Note"]];
    ST.cands.forEach(c=>rows.push([c.email,c.added?"Y":"N",c.offered?"Y":"N",c.sent?"Y":"N",stageOf(c),statusOf(c),c.ts||"",c.note||""]));
    return rows.map(r=>r.map(v=>String(v==null?"":v).replace(/[\t\r\n]+/g," ")).join("\t")).join("\r\n"); }
  function sheetStatusHTML(c){ const T=TH();
    const s = c.skip ? {t:"Skipped",b:T.skipTx} : (c.added&&c.offered) ? {t:"Done",b:COLORS.change}
            : c.added ? {t:"Attached",b:T.accent} : {t:"Pending",b:T.chipNeutral};
    return `<span style="display:inline-block;background:${s.b};color:#fff;border-radius:5px;padding:2px 9px;font-weight:700;font-size:11px;white-space:nowrap">${s.t}</span>`; }
  function sheetCountsHTML(){ const T=TH(), s=sheetStats();
    return `<b style="color:${T.text}">${s.total}</b> on the list &middot; <b style="color:${T.text}">${s.pend}</b> still to do &middot; ${s.done} done &middot; ${s.att} attached &middot; ${s.skp} skipped`; }
  function sheetChipsHTML(){ const T=TH();
    return SHEET_FILTERS.map(([k,l])=>`<button data-sfilt="${k}" title="Show ${l.toLowerCase()}" style="padding:6px 12px;border-radius:999px;border:1px solid ${sheetFilter===k?T.accent:T.border};background:${sheetFilter===k?T.accent:"transparent"};color:${sheetFilter===k?"#fff":T.muted};cursor:pointer;font-weight:600;font-size:11px">${l}</button>`).join(""); }
  function sheetTableHTML(){ const T=TH();
    const cell=`padding:6px 8px;border-top:1px solid ${T.border};vertical-align:middle`;
    // A visible border on every box, on every row: on plain white rows a transparent border made the
    // email and note fields look like read-only text, so nobody realised they could fix a typo here.
    const inpS=`width:100%;box-sizing:border-box;padding:6px 7px;background:${T.input};color:${T.text};border:1px solid ${T.inputBorder};border-radius:6px;font:12px ui-monospace,monospace`;
    const act=`padding:5px 10px;background:${T.btnGrey};color:${T.btnGreyTx};border:0;border-radius:6px;cursor:pointer;font-weight:600;font-size:11px`;
    const th=`padding:8px;text-align:left;font-size:10px;letter-spacing:.05em;text-transform:uppercase;color:${T.muted};font-weight:700`;
    const rows=ST.cands.map((c,i)=>({c,i})).filter(x=>sheetMatch(x.c)).map(({c,i})=>
      `<tr data-em="${esc(c.email)}" style="${c.skip?`background:${T.card};`:i===ST.cur?`background:${T.rowHi};`:""}">
        <td style="${cell};color:${T.muted};text-align:right;width:38px">${i+1}</td>
        <td style="${cell}"><input data-sf="email" value="${esc(c.email)}" spellcheck="false" title="Correct the address here — it saves when you press Enter or click away" style="${inpS}${c.skip?";text-decoration:line-through":""}"></td>
        <td style="${cell};text-align:center;width:76px"><input type="checkbox" data-sf="added" ${c.added?"checked":""} title="Attached to the vacancy" style="width:16px;height:16px;cursor:pointer"></td>
        <td style="${cell};text-align:center;width:80px"><input type="checkbox" data-sf="offered" ${c.offered?"checked":""} title="Offer submitted" style="width:16px;height:16px;cursor:pointer"></td>
        <td style="${cell};width:104px">${sheetStatusHTML(c)}</td>
        <td style="${cell}"><input data-sf="note" value="${esc(c.note||"")}" placeholder="&mdash;" title="Your own note — the reason shows here when someone is skipped" style="${inpS};font-family:inherit"></td>
        <td style="${cell};white-space:nowrap;width:158px;text-align:right">
          <button data-sa="${c.skip?"unskip":"skip"}" title="${c.skip?"Put them back on the list":"Leave this person out of the run"}" style="${act}">${c.skip?"Un-skip":"Skip"}</button>
          <button data-sa="del" title="Take this person off the list entirely (you can undo)" style="${act};margin-left:5px">Remove</button>
        </td></tr>`).join("");
    const news=sheetNew.map((v,n)=>
      `<tr data-newi="${n}" style="background:${T.card}">
        <td style="${cell};color:${T.muted};text-align:right">&#65291;</td>
        <td style="${cell}"><input data-nf="email" value="${esc(v)}" spellcheck="false" placeholder="name@student.uts.edu.au" style="${inpS};border-color:${T.accent}"></td>
        <td colspan="4" style="${cell};color:${T.muted};font-size:11px">Type an email address, then press Enter to add them.</td>
        <td style="${cell};text-align:right"><button data-na="${n}" style="${act}">Cancel</button></td></tr>`).join("");
    const empty=(!rows&&!news)?`<tr><td colspan="7" style="${cell};color:${T.muted};text-align:center;padding:22px 8px">${ST.cands.length?"Nothing matches this filter — press <b>All</b> to see everyone.":"No one on the list yet — press <b>Paste a list</b> or <b>Add a row</b>."}</td></tr>`:"";
    return `<table style="width:100%;border-collapse:collapse;background:${T.panel};border:1px solid ${T.border};border-radius:10px;overflow:hidden">
      <thead><tr style="background:${T.card}">
        <th style="${th};text-align:right">#</th><th style="${th}">Email</th>
        <th style="${th};text-align:center">Attached</th><th style="${th};text-align:center">Offer sent</th>
        <th style="${th}">Status</th><th style="${th}">Note</th><th style="${th};text-align:right">&nbsp;</th>
      </tr></thead><tbody>${rows}${empty}${news}</tbody></table>`; }
  function sheetWarn(el,msg){ if(el){ const back=TH().inputBorder; el.style.border="1px solid "+COLORS.bad; setTimeout(()=>{ try{el.style.border="1px solid "+back;}catch(e){} },1800); } hrToast(msg); }
  // Remove is the only destructive edit here, so it always comes with a way back.
  function sheetUndoToast(msg,onUndo){ const T=TH();
    document.getElementById("od-undo")?.remove();
    const t=document.createElement("div"); t.id="od-undo";
    Object.assign(t.style,{position:"fixed",bottom:"26px",left:"50%",transform:"translateX(-50%)",display:"flex",alignItems:"center",gap:"12px",background:T.panel,color:T.text,border:"1px solid "+T.border,padding:"10px 12px 10px 16px",borderRadius:"9px",fontWeight:"600",fontSize:"13px",zIndex:2147483046,boxShadow:"0 8px 26px rgba(0,0,0,.45)"});
    t.innerHTML=`<span></span><button id="od-undo-go" style="padding:6px 12px;background:${T.accent};color:#fff;border:0;border-radius:7px;cursor:pointer;font-weight:700;font-size:12px">Undo</button>`;
    t.querySelector("span").textContent=msg;
    document.body.appendChild(t);
    const kill=setTimeout(()=>t.remove(),8000);
    t.querySelector("#od-undo-go").onclick=()=>{ clearTimeout(kill); t.remove(); if(onUndo)onUndo(); }; }
  function openSheet(){
    const T=TH();
    document.getElementById("od-sheet")?.remove();
    sheetNew=[]; sheetUndo=null;
    const hb=`padding:9px 13px;background:${T.btnGrey};color:${T.btnGreyTx};border:0;border-radius:8px;cursor:pointer;font-weight:600;font-size:12px`;
    const o=document.createElement("div"); o.id="od-sheet";
    Object.assign(o.style,{position:"fixed",inset:"0",zIndex:2147483022,background:T.overlay,overflow:"auto",font:"13px/1.45 system-ui,sans-serif",color:T.text});
    o.innerHTML=`
      <div style="max-width:1040px;margin:0 auto;padding:16px">
        <div style="position:sticky;top:0;z-index:2;background:${T.panel};border:1px solid ${T.border};border-radius:10px;padding:12px 14px;margin-bottom:12px;box-shadow:0 8px 30px rgba(0,0,0,.5)">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
            <div style="flex:1;min-width:210px">
              <div style="font-weight:800;font-size:16px">Candidate list &mdash; live sheet</div>
              <div id="od-sheet-counts" style="color:${T.muted};font-size:11px;margin-top:2px">${sheetCountsHTML()}</div>
            </div>
            <button id="od-sh-add" title="Add one more person" style="${hb}">&#65291; Add a row</button>
            <button id="od-sh-paste" title="Paste a whole list of emails at once" style="${hb}">Paste a list</button>
            <button id="od-sh-csv" title="Save the list as a spreadsheet file you can open in Excel" style="${hb}">Download for Excel</button>
            <button id="od-sh-copy" title="Copy the list so you can paste it straight into an open Excel sheet" style="${hb}">Copy for Excel</button>
            <button id="od-sh-close" style="padding:9px 16px;background:${T.accent};color:#fff;border:0;border-radius:8px;cursor:pointer;font-weight:700;font-size:12px">Done</button>
          </div>
          <div id="od-sheet-chips" style="display:flex;gap:6px;margin-top:10px;flex-wrap:wrap">${sheetChipsHTML()}</div>
          <div style="margin-top:8px;font-size:11px;color:${T.muted}">Type in a box or tick a box &mdash; it saves as you go, and the run picks it up straight away. You can paste a column copied from Excel anywhere on this page.</div>
        </div>
        <div id="od-sheet-body">${sheetTableHTML()}</div>
        <div style="height:30px"></div>
      </div>`;
    document.body.appendChild(o);
    const push=()=>{ save(); render(lastState); };                       // save + refresh the panel; never clicks NEO
    const redraw=()=>{ o.querySelector("#od-sheet-body").innerHTML=sheetTableHTML();
      o.querySelector("#od-sheet-counts").innerHTML=sheetCountsHTML();
      o.querySelector("#od-sheet-chips").innerHTML=sheetChipsHTML();
      sheetSigLast=sheetSig(); bind(); };
    function bind(){
      o.querySelectorAll("[data-sfilt]").forEach(b=>b.onclick=()=>{ sheetFilter=b.getAttribute("data-sfilt"); redraw(); });
      o.querySelectorAll("tr[data-em]").forEach(tr=>{
        const c=findCand(tr.getAttribute("data-em")); if(!c) return;
        const q=s=>tr.querySelector(s);
        const eIn=q('[data-sf="email"]');
        if(eIn) eIn.onchange=()=>{ const v=(eIn.value||"").trim();
          if(!v || emailNorm(v)===emailNorm(c.email)){ eIn.value=c.email; return; }
          if(!isEmail(v)){ sheetWarn(eIn,"That doesn't look like an email address — check for a typo."); eIn.value=c.email; return; }
          if(findCand(v)){ sheetWarn(eIn,v+" is already on the list."); eIn.value=c.email; return; }
          logEv(c.email,"edit","email corrected to "+v); c.email=v; push(); redraw(); };
        const aIn=q('[data-sf="added"]');
        if(aIn) aIn.onchange=()=>{ c.added=!!aIn.checked; c.ts=nowISO(); logEv(c.email,c.added?"added":"unadded","changed in the sheet"); push(); redraw(); };
        const oIn=q('[data-sf="offered"]');
        if(oIn) oIn.onchange=()=>{ c.offered=!!oIn.checked; c.ts=nowISO(); logEv(c.email,c.offered?"offered":"unoffered","changed in the sheet"); push(); redraw(); };
        const nIn=q('[data-sf="note"]');
        if(nIn) nIn.onchange=()=>{ c.note=(nIn.value||"").trim(); push(); };   // no redraw — keeps the cursor where it is
        tr.querySelectorAll("[data-sa]").forEach(b=>b.onclick=()=>{
          const a=b.getAttribute("data-sa");
          if(a==="skip"){ const why=prompt(`Why is ${c.email} being skipped?\n(for example: no match in NEO, duplicate, withdrew)`, c.note||"no match"); if(why==null) return; skipCand(c.email,why); }
          else if(a==="unskip"){ c.skip=false; c.note=""; logEv(c.email,"retry","un-skipped in the sheet"); if(ST.cur==null){ const i=nextIncomplete(); ST.cur=i>=0?i:null; } }
          else if(a==="del"){ const i=ST.cands.indexOf(c); if(i<0) return;
            sheetUndo={c:JSON.parse(JSON.stringify(c)),i}; ST.cands.splice(i,1);
            if(ST.cur!=null){ if(ST.cur===i){ const nx=nextIncomplete(); ST.cur=nx>=0?nx:null; } else if(ST.cur>i){ ST.cur--; } }
            logEv(c.email,"removed","removed in the sheet");
            sheetUndoToast(c.email+" removed from the list.",()=>{ if(!sheetUndo) return;
              ST.cands.splice(Math.min(sheetUndo.i,ST.cands.length),0,sheetUndo.c); sheetUndo=null; push(); redraw(); }); }
          push(); redraw(); }); });
      o.querySelectorAll("tr[data-newi]").forEach(tr=>{
        const n=+tr.getAttribute("data-newi"), inp=tr.querySelector('[data-nf="email"]');
        let viaEnter=false;
        if(inp){
          inp.onkeydown=e=>{ if(e.key==="Enter"){ viaEnter=true; e.preventDefault(); inp.blur(); } };
          inp.onchange=()=>{ const v=(inp.value||"").trim(); sheetNew[n]=v;
            if(!v){ viaEnter=false; return; }
            if(!isEmail(v)){ sheetWarn(inp,"That doesn't look like an email address — check for a typo."); viaEnter=false; return; }
            if(findCand(v)){ sheetWarn(inp,v+" is already on the list."); viaEnter=false; return; }
            importEmails(v); sheetNew.splice(n,1);
            const again=viaEnter; viaEnter=false;
            if(again) sheetNew.push("");                                  // keep a fresh row ready for fast typing
            push(); redraw(); hrToast(v+" added to the list.");
            if(again){ const f=o.querySelector(`tr[data-newi="${sheetNew.length-1}"] [data-nf="email"]`); if(f) f.focus(); } }; }
        const cx=tr.querySelector("[data-na]"); if(cx) cx.onclick=()=>{ sheetNew.splice(n,1); redraw(); }; }); }
    bind();
    // Paste a column straight out of Excel — anywhere on the sheet. One address is treated as normal typing.
    o.addEventListener("paste",e=>{
      const t=(e.clipboardData&&e.clipboardData.getData("text"))||"";
      if(emailsIn(t).length<2) return;
      e.preventDefault(); const r=importEmails(t); sheetNew=[]; push(); redraw();
      hrToast(`${r.add} added, ${r.re} already on the list.`); },true);
    o.querySelector("#od-sh-add").onclick=()=>{ sheetNew.push(""); redraw();
      const f=o.querySelector(`tr[data-newi="${sheetNew.length-1}"] [data-nf="email"]`); if(f) f.focus(); };
    o.querySelector("#od-sh-paste").onclick=()=>{ const t=prompt("Paste candidate emails — one per line, commas or semicolons, or an Excel column (CSV is fine):",""); if(t==null) return;
      const r=importEmails(t); push(); redraw(); hrToast(`${r.add} added, ${r.re} already on the list.`); };
    o.querySelector("#od-sh-csv").onclick=()=>downloadBytes("NEO Open Day - candidate list.xlsx", trackerXLSX(), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    o.querySelector("#od-sh-copy").onclick=()=>{ const tsv=sheetTSV();
      if(navigator.clipboard&&navigator.clipboard.writeText) navigator.clipboard.writeText(tsv).then(()=>hrToast("Copied. In Excel, click a cell and press Ctrl (or Cmd) + V."),()=>hrToast("Copying was blocked — use Download for Excel instead."));
      else hrToast("Copying isn't available here — use Download for Excel instead."); };
    o.querySelector("#od-sh-close").onclick=()=>{ if(sheetTimer){ clearInterval(sheetTimer); sheetTimer=null; } o.remove(); render(lastState); };
    // Live refresh: the run keeps ticking people off while this is open. Never redraw while someone is
    // typing in it, and only redraw when something actually changed.
    sheetSigLast=sheetSig();
    if(sheetTimer) clearInterval(sheetTimer);
    sheetTimer=setInterval(()=>{
      const el=document.getElementById("od-sheet");
      if(!el){ clearInterval(sheetTimer); sheetTimer=null; return; }
      const a=document.activeElement;
      if(a && el.contains(a) && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName)) return;
      if(sheetSig()!==sheetSigLast) redraw();
    },1200); }

  // ================= Batch D overlays: full-auto confirm · completion · forward-to-HR =================
  function pendingCands(){ return ST.cands.filter(c=>!c.skip && !isDone(c)); }
  function erroredCands(){ return ST.cands.filter(c=>c.skip); }
  function errorCSV(){ const rows=[["Email","Reason"]]; erroredCands().forEach(c=>rows.push([c.email,c.note||"error"])); return rows.map(r=>r.map(csvCell).join(",")).join("\r\n"); }

  // Full-auto safety confirm — shown from Start ONLY when CFG.MODE==="auto" && masterSafety. Cancel closes; Confirm runs after a 3s gate.
  function openFullAutoConfirm(){
    const T=TH();
    document.getElementById("od-fa-confirm")?.remove();
    const pend=pendingCands(), ap=activeProfile(), irc=activeIrc()||(askPending()?"(IRC not set)":"(none)");
    const emailList = pend.length
      ? pend.map(c=>`<li style="padding:2px 0;font-family:ui-monospace,monospace;font-size:12px">${esc(c.email)}</li>`).join("")
      : `<li style="color:${T.muted};list-style:none">No pending candidates.</li>`;
    const fieldRows = ap ? FIELDS(ap).map(f=>`<tr><td style="padding:3px 12px 3px 0;color:${T.muted};vertical-align:top;white-space:nowrap">${esc(f.label)}</td><td style="padding:3px 0;font-family:ui-monospace,monospace;color:${T.text}">${esc(f.value)}</td></tr>`).join("") : "";
    const o=document.createElement("div"); o.id="od-fa-confirm";
    Object.assign(o.style,{position:"fixed",inset:"0",zIndex:2147483030,background:T.overlay,overflow:"auto",font:"13px/1.45 system-ui,sans-serif",color:T.text});
    o.innerHTML=`
      <div style="max-width:560px;width:calc(100% - 32px);margin:40px auto;background:${T.panel};border:1px solid ${T.border};border-radius:12px;padding:20px;box-shadow:0 12px 40px rgba(0,0,0,.5)">
        <div style="font-weight:800;font-size:17px;margin-bottom:8px">Start FULL AUTO &mdash; confirm</div>
        <div style="border:1.5px solid ${T.danger};border-radius:8px;padding:10px 12px;margin-bottom:14px"><b style="color:${T.danger}">Warning.</b> Full auto fills and submits every offer without stopping at the final Send. Test in <b>Semi-auto</b> on 1&ndash;2 candidates first and verify every field below.</div>
        <div style="margin-bottom:12px"><div style="font-weight:700;margin-bottom:2px">Active IRC</div><div style="font-family:ui-monospace,monospace">${esc(irc)}</div></div>
        <div style="margin-bottom:12px"><div style="font-weight:700;margin-bottom:4px">${pend.length} candidate(s) will be enrolled</div><ul style="margin:0;max-height:150px;overflow:auto;border:1px solid ${T.border};border-radius:8px;padding:8px 8px 8px 24px">${emailList}</ul></div>
        <div style="margin-bottom:6px"><div style="font-weight:700;margin-bottom:4px">Template values &middot; ${esc(ap?(ap.label||irc):irc)}</div><table style="width:100%;border-collapse:collapse;font-size:12px">${fieldRows||`<tr><td style="color:${T.muted}">No template values.</td></tr>`}</table></div>
        <div style="display:flex;gap:10px;margin-top:18px;justify-content:flex-end">
          <button id="od-fa-cancel" style="padding:11px 18px;background:${T.btnGrey};color:${T.btnGreyTx};border:0;border-radius:8px;font-weight:600;cursor:pointer">Cancel</button>
          <button id="od-fa-go" disabled style="padding:11px 20px;background:${T.btnGrey};color:${T.muted};border:0;border-radius:8px;font-weight:700;cursor:not-allowed;font-size:14px">Please wait 3</button>
        </div>
      </div>`;
    document.body.appendChild(o);
    const cancel=o.querySelector("#od-fa-cancel"), go=o.querySelector("#od-fa-go");
    if(cancel) cancel.onclick=()=>o.remove();
    let n=3; const iv=setInterval(()=>{ n--; if(n>0){ if(go) go.textContent="Please wait "+n; } else { clearInterval(iv); if(go){ go.textContent="Start full auto"; go.disabled=false; go.style.cursor="pointer"; go.style.background=T.accent; go.style.color="#fff"; } } },1000);
    if(go) go.onclick=()=>{ if(go.disabled) return; clearInterval(iv); o.remove(); ST.running=true; armScanIfNeeded(); save(); run(); };
  }

  // One-offer send confirm. Holding Shift in Full auto lights the MANUAL pane and exposes a live
  // "Submit →". That button sends a real offer to a real student, so with Master Safety ON it must ask
  // first — exactly like Start does. Without this, Shift was the one way past the 3-second gate.
  function openSubmitConfirm(action){
    const T=TH(); document.getElementById("od-sb-confirm")?.remove();
    const c=curCand(), ap=activeProfile(), irc=activeIrc()||"(none)";
    const o=document.createElement("div"); o.id="od-sb-confirm";
    Object.assign(o.style,{position:"fixed",inset:"0",zIndex:2147483030,background:T.overlay,overflow:"auto",font:"13px/1.45 system-ui,sans-serif",color:T.text});
    o.innerHTML=`
      <div style="max-width:480px;width:calc(100% - 32px);margin:60px auto;background:${T.panel};border:1px solid ${T.border};border-radius:12px;padding:20px;box-shadow:0 12px 40px rgba(0,0,0,.5)">
        <div style="font-weight:800;font-size:17px;margin-bottom:8px">Send this offer &mdash; confirm</div>
        <div style="border:1.5px solid ${T.danger};border-radius:8px;padding:10px 12px;margin-bottom:14px"><b style="color:${T.danger}">Warning.</b> You are holding <b>Shift</b> while the helper is in <b>Full auto</b>. Pressing Submit sends this offer to the applicant straight away. It cannot be un-sent.</div>
        <div style="margin-bottom:10px"><div style="font-weight:700;margin-bottom:2px">Applicant</div><div style="font-family:ui-monospace,monospace">${esc(c?c.email:"(none)")}</div></div>
        <div style="margin-bottom:6px"><div style="font-weight:700;margin-bottom:2px">Vacancy</div><div style="font-family:ui-monospace,monospace">${esc(irc)}${ap&&ap.label?` &middot; ${esc(ap.label)}`:""}</div></div>
        <div style="display:flex;gap:10px;margin-top:18px;justify-content:flex-end">
          <button id="od-sb-cancel" style="padding:11px 18px;background:${T.btnGrey};color:${T.btnGreyTx};border:0;border-radius:8px;font-weight:600;cursor:pointer">Cancel</button>
          <button id="od-sb-go" disabled style="padding:11px 20px;background:${T.btnGrey};color:${T.muted};border:0;border-radius:8px;font-weight:700;cursor:not-allowed;font-size:14px">Please wait 3</button>
        </div>
      </div>`;
    document.body.appendChild(o);
    const cancel=o.querySelector("#od-sb-cancel"), go=o.querySelector("#od-sb-go");
    if(cancel) cancel.onclick=()=>o.remove();
    let n=3; const iv=setInterval(()=>{ n--; if(n>0){ if(go) go.textContent="Please wait "+n; } else { clearInterval(iv); if(go){ go.textContent="Send this offer"; go.disabled=false; go.style.cursor="pointer"; go.style.background=T.accent; go.style.color="#fff"; } } },1000);
    if(go) go.onclick=()=>{ if(go.disabled) return; clearInterval(iv); o.remove(); try{action();}catch(e){} };
  }

  // Completion overlay — errored/skipped emails + error CSV + Forward to HR. Fired ONCE by render() on the transition to complete.
  function openDoneOverlay(){
    const T=TH();
    document.getElementById("od-done")?.remove();
    const errs=erroredCands();
    const rows = errs.length
      ? errs.map(c=>`<tr><td style="padding:5px 12px 5px 0;font-family:ui-monospace,monospace;font-size:12px;vertical-align:top">${esc(c.email)}</td><td style="padding:5px 0;color:${T.muted};font-size:12px">${esc(c.note||"error")}</td></tr>`).join("")
      : `<tr><td colspan="2" style="color:${T.muted}">No errors.</td></tr>`;
    const o=document.createElement("div"); o.id="od-done";
    Object.assign(o.style,{position:"fixed",inset:"0",zIndex:2147483032,background:T.overlay,overflow:"auto",font:"13px/1.45 system-ui,sans-serif",color:T.text});
    o.innerHTML=`
      <div style="max-width:560px;width:calc(100% - 32px);margin:40px auto;background:${T.panel};border:1px solid ${T.border};border-radius:12px;padding:20px;box-shadow:0 12px 40px rgba(0,0,0,.5)">
        <div style="font-weight:800;font-size:17px;margin-bottom:2px">The following emails had an error</div>
        <div style="color:${T.muted};font-size:12px;margin-bottom:12px">${errs.length} candidate(s) were skipped or could not be completed. Everyone else is done.<br>The full list has been saved to your <b>Downloads</b> folder &mdash; keep that file if you want to pick this run up later.</div>
        <div style="border:1px solid ${T.border};border-radius:8px;padding:10px 12px;max-height:300px;overflow:auto"><table style="width:100%;border-collapse:collapse">${rows}</table></div>
        <div style="display:flex;gap:10px;margin-top:18px;flex-wrap:wrap;justify-content:flex-end">
          <button id="od-err-csv" style="padding:10px 16px;background:${T.btnGrey};color:${T.btnGreyTx};border:0;border-radius:8px;font-weight:600;cursor:pointer">Download error list (Excel)</button>
          <button id="od-hr" style="padding:10px 16px;background:${T.accent};color:#fff;border:0;border-radius:8px;font-weight:600;cursor:pointer">Forward to HR</button>
          <button id="od-done-close" style="padding:10px 16px;background:transparent;color:${T.muted};border:1px solid ${T.border};border-radius:8px;font-weight:600;cursor:pointer">Close</button>
        </div>
      </div>`;
    document.body.appendChild(o);
    if(o.querySelector("#od-err-csv")) o.querySelector("#od-err-csv").onclick=()=>download("NEO Open Day - error list.csv", "﻿"+errorCSV(), "text/csv;charset=utf-8");
    if(o.querySelector("#od-hr")) o.querySelector("#od-hr").onclick=()=>forwardToHR(erroredCands());
    // Close is the ONLY thing that dismisses this. Downloading the list or forwarding to HR leaves it up,
    // so nobody loses the list of who needs following up by pressing the button that helps them.
    if(o.querySelector("#od-done-close")) o.querySelector("#od-done-close").onclick=()=>{ ST.doneAck=true; save(); o.remove(); };
  }

  // Forward-to-HR — opens a plain-text mailto AND copies a rich HTML block for pasting into the email body.
  function forwardToHR(cands){
    const src=(cands&&cands.length)?cands:ST.cands;
    const irc=activeIrc()||PF.activeIrc||"";
    const emails=src.map(c=>c.email);
    const subject=irc+" : Add list to vacancy";
    const plain=["Hey team,","","Could you please add the following candidates to vacancy "+irc+":",""].concat(emails).concat(["","Once done, could you please advise as I will need to send out contracts as soon as possible.","","Thanks."]).join("\n");
    const tRows=emails.map(e=>`<tr><td style="border:1px solid #ccc;padding:4px 8px;font-family:monospace">${esc(e)}</td></tr>`).join("");
    const html=`<div><p>Hey team,</p><p>Could you please add the following candidates to vacancy <b>${esc(irc)}</b>:</p>`+
      `<table style="border-collapse:collapse"><thead><tr><th style="border:1px solid #ccc;padding:4px 8px;text-align:left">Email</th></tr></thead><tbody>${tRows}</tbody></table>`+
      `<p>Once done, could you please advise as I will need to send out contracts as soon as possible.</p></div>`;
    const mailto="mailto:hrclientservices@uts.edu.au?subject="+encodeURIComponent(subject)+"&body="+encodeURIComponent(plain);
    const openMail=()=>{ try{ const a=document.createElement("a"); a.href=mailto; a.style.display="none"; document.body.appendChild(a); a.click(); a.remove(); }catch(e){ try{location.href=mailto;}catch(_){}} };
    const finish=ok=>{ openMail(); hrToast(ok?"Email opened. Press Ctrl (or Cmd) + V to paste the candidate list into the email body.":"Email opened. Clipboard was blocked - the plain list is already in the email body."); };
    try{
      if(navigator.clipboard && window.ClipboardItem){
        const item=new ClipboardItem({ "text/html":new Blob([html],{type:"text/html"}), "text/plain":new Blob([plain],{type:"text/plain"}) });
        navigator.clipboard.write([item]).then(()=>finish(true),()=>finish(false));
      } else if(navigator.clipboard && navigator.clipboard.writeText){
        navigator.clipboard.writeText(plain).then(()=>finish(true),()=>finish(false));
      } else { finish(false); }
    }catch(e){ finish(false); }
  }
  function hrToast(msg){ const t=document.createElement("div"); t.textContent=msg; Object.assign(t.style,{position:"fixed",bottom:"26px",left:"50%",transform:"translateX(-50%)",maxWidth:"440px",background:TH().accent,color:"#fff",padding:"11px 18px",borderRadius:"8px",fontWeight:"600",fontSize:"13px",textAlign:"center",zIndex:2147483045,boxShadow:"0 6px 20px rgba(0,0,0,.45)"}); document.body.appendChild(t); setTimeout(()=>t.remove(),4200); }

  // ---------------- panel ----------------
  const chip=(t,bg)=>`<span style="display:inline-block;background:${bg};color:#fff;border-radius:4px;padding:1px 6px;margin-right:4px;font-weight:700;font-size:11px">${t}</span>`;
  // segmented control: visually joined buttons, hairline dividers, selected filled with the accent colour
  const segGroup=(items)=>{ const T=TH();
    return `<div style="display:flex;border:1px solid ${T.border};border-radius:8px;overflow:hidden;background:${T.segTrack}">`+
      items.map((it,i)=>`<button id="${it.id}" title="${esc(it.tip)}" style="flex:1;min-width:0;padding:10px 5px;background:${it.sel?T.accent:"transparent"};color:${it.sel?"#fff":T.segText};border:0;${i<items.length-1?`border-right:1px solid ${T.border};`:""}cursor:pointer;font-weight:${it.sel?"600":"500"};font-size:12px;line-height:1.2;text-align:center">${esc(it.label)}</button>`).join("")+
    `</div>`;
  };
  const stepCard=(n,title,inner)=>{ const T=TH(); return `<div style="border:1px solid ${T.border};border-radius:8px;padding:12px;margin-bottom:10px;background:${T.card}">
    <div style="text-align:center;margin-bottom:9px"><span style="color:${T.muted};font-weight:600">${n}</span>&nbsp;&nbsp;<span style="font-weight:600;font-size:12px;color:${T.text}">${title}</span></div>${inner}</div>`; };

  function render(state){
    lastState=state;
    const T=TH();
    // hide-from-list: if the active IRC was disabled or removed, fall back to the first still-visible one
    if(!PF.irc[PF.activeIrc] || PF.irc[PF.activeIrc].disabled){ const firstOn=Object.keys(PF.irc).find(k=>!PF.irc[k].disabled); if(firstOn){ PF.activeIrc=firstOn; savePF(); } }
    console.log(`[NEO helper] LIVE | ${modeLabel()} | ${scopeLabel()} | ${ST.running?"RUNNING":"PAUSED"} | ${state.step||state.page} | ${state.cand||""}${state.error?" | ERR: "+state.error:""}`);
    const done=ST.cands.filter(c=>c.added&&c.offered).length, att=ST.cands.filter(c=>c.added).length, off=ST.cands.filter(c=>c.offered).length, skp=ST.cands.filter(c=>c.skip).length;
    const pend=ST.cands.filter(c=>!c.skip&&!isDone(c)).length, cc=curCand(), ap=activeProfile();
    if(ST.cands.length&&pend===0){
      // Nothing left to run. Stop, and call off anything already scheduled — a click or a "return home"
      // queued a moment ago must not navigate out from under the popup the moment it appears.
      if(ST.running){ ST.running=false; save(); }
      cancelAuto();
      // The run is over, so save the whole list to Downloads now — before the browser is closed, the
      // list is cleared or somebody else logs in. Once per run; adding more people arms it again.
      saveRunCSV();
      if(skp>0 && !ST.doneAck && !document.getElementById("od-done")) openDoneOverlay();
    } else {
      if(ST.doneAck||ST.csvSaved){ ST.doneAck=false; ST.csvSaved=false; save(); }
      // Part-way through: drop a checkpoint every CSV_EVERY finished candidates, so an interrupted run
      // always has a file on disk to come back to. Only while a run is actually going — nobody wants a
      // download landing because they opened the panel to look at the list.
      if(ST.running) checkpointCSV();
    }
    const modeTitle={auto:"Full auto",semi:"Semi-auto",manual:"Manual"}[CFG.MODE]; const scopeTitle={full:"Attach + offer",add:"Attach only",offer:"Send offer only"}[CFG.SCOPE];
    const _old=document.getElementById("neo-od-panel"); const prevScroll=_old?_old.scrollTop:0; _old?.remove();  // keep scroll across re-renders (e.g. Shift)
    const p=document.createElement("div"); p.id="neo-od-panel";
    Object.assign(p.style,{position:"fixed",right:"12px",top:"12px",zIndex:2147483001,width:"330px",boxSizing:"border-box",maxHeight:"94vh",overflow:"auto",font:"12px/1.4 system-ui,sans-serif",background:T.panel,color:T.text,border:"1px solid "+T.border,borderRadius:"8px",padding:"10px 12px",boxShadow:"0 6px 24px rgba(0,0,0,.35)"});
    if(panelPos&&panelPos.left){ Object.assign(p.style,{left:panelPos.left,top:panelPos.top,right:"auto"}); }
    p.style.borderTopWidth="3px"; p.style.borderTopColor=masterSafety?T.accent:T.danger;   // thin top accent bar; T.danger (red) = Master Safety OFF (persistent warning)
    const tbtn=(dk,i,lbl,on,ttl)=>`<button data-${dk}="${i}" title="${ttl}" style="font-size:10px;font-weight:600;background:${on?T.text:"transparent"};color:${on?T.panel:T.muted};border:${on?"0":"1px solid "+T.inputBorder};border-radius:4px;padding:1px 5px;cursor:pointer">${lbl}</button>`;
    const list=ST.cands.map((c,i)=>{
      const rs=`display:flex;gap:3px;align-items:center;padding:2px 0;${i===ST.cur?`background:${T.rowHi};border-radius:4px;`:""}${c.skip?`color:${T.skipTx};`:""}`;
      const note=(c.note||"error").replace(/"/g,"'");
      const nm=`<span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap${i===ST.cur?";font-weight:700":""}${c.skip?";text-decoration:line-through":""}"${c.skip?` title="${note}"`:""}>${c.email}${c.addCount>1?` <span style="opacity:.6">&times;${c.addCount}</span>`:""}</span>`;
      const tog=tbtn("ta",i,"A",c.added,"toggle Added on/off")+tbtn("to",i,"O",c.offered,"toggle Offered on/off");
      const res=`<button data-a="${i}" title="resume at attach" style="font-size:10px;font-weight:600;background:transparent;color:${T.muted};border:0;border-radius:4px;padding:1px 4px;cursor:pointer">at</button><button data-o="${i}" title="resume at offer" style="font-size:10px;font-weight:600;background:transparent;color:${T.muted};border:0;border-radius:4px;padding:1px 4px;cursor:pointer">of</button>`;
      const rt=c.skip?`<button data-r="${i}" title="retry (${note})" style="font-size:10px;background:transparent;color:${T.skipTx};border:1px solid ${T.border};border-radius:4px;padding:1px 5px;cursor:pointer">&#8635;</button>`:"";
      const ctrls=`<div style="display:flex;align-items:center;gap:3px;border-left:1px solid ${T.border};padding-left:6px">${tog}${res}${rt}</div>`;
      return `<div data-ci="${i}" style="${rs}">${nm}${ctrls}</div>`;
    }).join("")||`<div style="opacity:.6">No candidates — Import emails.</div>`;

    const ircOpts=Object.keys(PF.irc).filter(k=>!PF.irc[k].disabled).map(k=>`<option value="${esc(k)}" ${k===PF.activeIrc?"selected":""}>${esc(k)}${PF.irc[k].blocked?" (blocked)":""}${isAsk(PF.irc[k])?" — asks for the IRC":""}</option>`).join("")||`<option value="">(none)</option>`;
    // "Always Ask" templates carry no IRC of their own, so show the one in use with a way to change it.
    const askRow = isAsk(ap) ? (()=>{ const cur=askIrcOf(PF.activeIrc);
      return `<div style="margin-top:7px;display:flex;gap:6px;align-items:center;flex-wrap:wrap;border:1px dashed ${cur?T.border:T.varyBd};background:${cur?"transparent":T.varyBg};border-radius:7px;padding:7px 9px">
        <span style="font-size:11px;color:${cur?T.muted:T.varyTx}">Vacancy for this run</span>
        <b style="font-family:ui-monospace,monospace;font-size:12px;color:${cur?T.text:T.varyTx}">${cur?esc(cur):"not set yet"}</b>
        <button id="od-setirc" title="Type the IRC this one-size-fits-all template should use" style="margin-left:auto;padding:5px 10px;background:${cur?T.btnGrey:T.accent};color:${cur?T.btnGreyTx:"#fff"};border:0;border-radius:6px;cursor:pointer;font-weight:600;font-size:11px">${cur?"Change IRC":"Set IRC"}</button>
      </div>`; })() : "";

    const clearRow = ST.cands.length ? (clearArm
      ? `<div style="margin-top:7px;display:flex;gap:6px;align-items:center;justify-content:flex-end"><span style="font-size:11px;color:${T.danger};font-weight:600">Clear all ${ST.cands.length}?</span><button id="od-clearyes" style="padding:6px 10px;background:${COLORS.bad};color:#fff;border:0;border-radius:6px;cursor:pointer;font-weight:700;font-size:11px">Yes, clear</button><button id="od-clearno" style="padding:6px 10px;background:${T.btnGrey};color:${T.btnGreyTx};border:0;border-radius:6px;cursor:pointer;font-weight:600;font-size:11px">Cancel</button></div>`
      : `<div style="margin-top:7px;text-align:right"><button id="od-clearall" title="Wipe the whole candidate list (asks to confirm)" style="padding:5px 11px;background:transparent;color:${T.danger};border:1px solid ${T.danger};border-radius:6px;cursor:pointer;font-weight:600;font-size:11px">Clear all</button></div>`) : "";
    const safetyRow = shiftHeld
      ? `<div style="margin-top:8px;border-top:1px dashed ${T.border};padding-top:8px"><label style="display:flex;align-items:center;gap:8px;cursor:pointer;font-size:11px;color:${T.text}"><input type="checkbox" id="od-safety" ${masterSafety?"checked":""} style="width:15px;height:15px"><span>Master Safety <b style="color:${masterSafety?T.text:T.danger}">${masterSafety?"ON":"OFF"}</b> <span style="color:${T.muted};font-weight:400">&middot; when OFF, Full auto skips the confirm step</span></span></label></div>`
      : "";
    const step1 = stepCard(1,"Emails",
      `<button id="od-import" style="width:100%;padding:10px;background:${T.btnGrey};color:${T.btnGreyTx};border:0;border-radius:8px;cursor:pointer;font-weight:600;font-size:13px">Import / paste emails</button>
       <button id="od-resume" title="Pick a saved run CSV to carry on where it left off. The file's Added / Offered / Skipped columns are used, and nobody is removed." style="width:100%;margin-top:6px;padding:9px;background:transparent;color:${T.text};border:1px solid ${T.inputBorder};border-radius:8px;cursor:pointer;font-weight:600;font-size:12px">Resume from a saved CSV &#9656;</button>
       <button id="od-sheet-open" title="Open the whole list as a spreadsheet you can edit — tick people off, fix an address, add or remove someone" style="width:100%;margin-top:6px;padding:9px;background:transparent;color:${T.text};border:1px solid ${T.inputBorder};border-radius:8px;cursor:pointer;font-weight:600;font-size:12px">Open the list as a sheet &#9656;</button>
       <div style="margin-top:6px;font-size:11px;color:${T.muted}">${ST.cands.length} loaded &middot; <b style="color:${T.text}">${pend}</b> pending${skp?` &middot; ${skp} skipped`:""}</div>
       ${saveStateHTML()}
       <button id="od-watch" title="Open a second tab showing everyone as a plain table — for the manager who approves and sends the offers. Nothing is sent unless they press Send offer." style="width:100%;margin-top:7px;padding:9px;background:transparent;color:${T.text};border:1px solid ${T.inputBorder};border-radius:8px;cursor:pointer;font-weight:600;font-size:12px">Watch and accept &#9656;</button>
       <div style="margin-top:3px;font-size:10.5px;color:${T.muted};text-align:center">Opens a second tab for the approving manager</div>${clearRow}${safetyRow}`, "#22c55e");

    // Who is already on this vacancy. Reading NEO's applicant list is the only way to know for certain,
    // so the panel says plainly whether that has been done — and lets you do it on demand.
    const ros = rosFor(), rosN = ros.emails.length;
    const dupRow = `<div style="margin-top:8px;border-top:1px dashed ${T.border};padding-top:8px">
         <button id="od-dupcheck" title="Read this vacancy's applicant list in NEO and mark anyone already attached, so nobody is attached twice. This only reads — nothing is attached or sent." style="width:100%;padding:9px;background:transparent;color:${T.text};border:1px solid ${T.inputBorder};border-radius:8px;cursor:pointer;font-weight:600;font-size:12px">${ST.scan?"Stop checking":ros.complete?"Check again for duplicates &#9656;":"Check who's already attached &#9656;"}</button>
         <div style="margin-top:4px;font-size:10.5px;line-height:1.4;color:${T.muted}">${
           ST.scan ? `Reading the applicant list &mdash; nothing is being changed.`
           : ros.complete ? `Checked &middot; <b style="color:${T.text}">${rosN}</b> ${rosN===1?"person is":"people are"} already on this vacancy. Anyone on your list who is already there is skipped for attaching and goes straight to their offer.`
           : `Not checked yet. The helper will do this by itself when you press Start.`}</div></div>`;
    const step2 = stepCard(2,"Fields &amp; vacancy",
      `<div style="display:flex;gap:6px;align-items:center">
         <select id="od-irc" title="Which vacancy to process" style="flex:1;min-width:0;padding:8px;background:${T.input};color:${T.text};border:1px solid ${T.inputBorder};border-radius:6px;font-family:ui-monospace,monospace">${ircOpts}</select>
         <button id="od-editirc" title="Open the field editor" style="padding:9px 11px;background:${T.btnGrey};color:${T.btnGreyTx};border:0;border-radius:8px;cursor:pointer;font-weight:600">Edit templates &#9656;</button>
       </div>
       <div style="margin-top:7px;font-size:12px;font-weight:600;color:${T.text}">${ap?esc(ap.label||"(no label set)"):"—"}</div>
       <div style="margin-top:2px;font-size:11px;font-family:ui-monospace,monospace;color:${T.muted}">${ap?esc(previewText(ap)):"no template"}${ap&&ap.blocked?` <span style="color:${T.danger}">&middot; BLOCKED</span>`:""}</div>${askRow}${dupRow}`, "#eab308");

    const step3 = stepCard(3,"What to do",
      segGroup([
        {id:"od-s-full",  label:"Attach + offer",  tip:SCOPE_DESC.full,  sel:CFG.SCOPE==="full"},
        {id:"od-s-add",   label:"Attach only",     tip:SCOPE_DESC.add,   sel:CFG.SCOPE==="add"},
        {id:"od-s-offer", label:"Send offer only", tip:SCOPE_DESC.offer, sel:CFG.SCOPE==="offer"},
      ])+
      `<div style="margin-top:7px;font-size:11px;line-height:1.4;color:${T.muted}">${esc(SCOPE_DESC[CFG.SCOPE]||"")}</div>`, "#0ea5e9");

    // §4 mirrors the §5 deck: Manual = left zone (above the Manual pane), Semi/Full = right zone (above the Auto pane).
    const modeBtn=(id,label,sel,tip)=>`<button id="${id}" title="${esc(tip)}" style="flex:1;min-width:0;padding:10px 4px;background:${sel?T.accent:"transparent"};color:${sel?"#fff":T.segText};border:0;cursor:pointer;font-weight:${sel?"600":"500"};font-size:11px;line-height:1.2;text-align:center;white-space:nowrap">${esc(label)}</button>`;
    const step4 = stepCard(4,"How it runs",
      `<div style="display:flex;gap:8px">`+
        `<div style="flex:1;border:1px solid ${T.border};border-radius:8px;overflow:hidden;background:${T.segTrack};display:flex">${modeBtn("od-m-manual","Manual",CFG.MODE==="manual",MODE_DESC.manual)}</div>`+
        `<div style="flex:1;border:1px solid ${T.border};border-radius:8px;overflow:hidden;background:${T.segTrack};display:flex">${modeBtn("od-m-semi","Semi-auto",CFG.MODE==="semi",MODE_DESC.semi)}<div style="width:1px;background:${T.border}"></div>${modeBtn("od-m-auto","Full auto",CFG.MODE==="auto",MODE_DESC.auto)}</div>`+
      `</div>`+
      `<div style="margin-top:7px;font-size:11px;line-height:1.4;color:${T.muted}">${esc(MODE_DESC[CFG.MODE]||"")}</div>`+
      `<div style="display:flex;gap:8px;margin-top:6px" title="This is the pane it controls in Controls below"><div style="flex:1;text-align:center;color:${T.accent};font-size:13px;line-height:1;height:14px">${CFG.MODE==="manual"?"&#9662;":""}</div><div style="flex:1;text-align:center;color:${T.accent};font-size:13px;line-height:1;height:14px">${CFG.MODE!=="manual"?"&#9662;":""}</div></div>`);

    // ---- Control deck: two-pane cockpit. Left = Manual controls, Right = Auto controls. ----
    const manualUnlocked=(CFG.MODE==="manual")||shiftHeld;         // Next Step + Re-fill usable
    const overrideOn=shiftHeld&&CFG.MODE!=="manual";               // Shift override lit while in Semi/Auto
    const autoArmed=(CFG.MODE==="semi"||CFG.MODE==="auto");
    const hasStep=canStep(), isSubmitStep=/submit/i.test(goLabel||"");
    const proceedLeft=hasStep&&manualUnlocked;                     // manual stepping (Next Step / Submit if overridden)
    const proceedRight=hasStep&&!manualUnlocked&&isSubmitStep&&CFG.MODE!=="auto"; // Semi safety-hold Submit
    const primBtn=`padding:10px;background:${T.accent};color:#fff;border:0;border-radius:7px;cursor:pointer;font-weight:600;font-size:13px;width:100%`;
    const secBtn=`padding:9px;background:${T.btnGrey};color:${T.btnGreyTx};border:0;border-radius:7px;cursor:pointer;font-weight:600;font-size:12px;width:100%`;
    const lockBtn=`padding:9px;background:transparent;color:${T.muted};border:1px dashed ${T.inputBorder};border-radius:7px;cursor:not-allowed;font-weight:600;font-size:12px;width:100%`;
    const pane=(st,label,inner)=>{ const lock=st==="locked",ov=st==="override";
      const bd=ov?`2px dashed ${T.danger}`:lock?`1px dashed ${T.inputBorder}`:`2px solid ${T.accent}`;
      const glow=ov?`box-shadow:0 0 10px ${T.danger}77;`:lock?"":`box-shadow:0 0 8px ${T.accent}44;`;
      const led=lock?"&#9711;":"&#9679;", lk="", tx=ov?"OVERRIDE":lock?"LOCKED":"LIVE", col=ov?T.danger:lock?T.muted:T.accent;
      return `<div style="flex:1;min-width:0;border:${bd};border-radius:8px;padding:8px;opacity:${lock?".55":"1"};${ov?`background:${T.danger}14;`:""}${glow}"><div style="display:flex;align-items:center;gap:5px;font-size:9px;font-weight:700;letter-spacing:.04em;color:${col};margin-bottom:7px">${led}<span>${label} &middot; ${tx}${lk}</span></div>${inner}</div>`; };
    const leftState=CFG.MODE==="manual"?"live":(overrideOn?"override":"locked");
    const rightState=autoArmed?"live":"locked";
    const rightLabel=CFG.MODE==="auto"?"FULL AUTO":CFG.MODE==="semi"?"SEMI-AUTO":"AUTO";
    const nextH=proceedLeft?`<button id="od-proceed" title="${(goLabel||"").replace(/"/g,"'")}" style="${primBtn}">${stepLabel()} &rarr;</button>`:`<button disabled style="${lockBtn}">Next Step &rarr;</button>`;
    const refillH=manualUnlocked?`<button id="od-refill" title="Re-apply the field values (overwrite) if the auto-fill didn't take" style="${secBtn}">Re-fill fields</button>`:`<button disabled style="${lockBtn}">Re-fill fields</button>`;
    const stopBtn=`padding:10px;background:transparent;color:${T.danger};border:1.5px solid ${T.danger};border-radius:7px;cursor:pointer;font-weight:700;font-size:13px;width:100%`;
    const startH=autoArmed?(ST.running?`<button disabled style="${lockBtn}">Start</button>`:`<button id="od-run" style="${primBtn};animation:od-pulse 1.25s ease-in-out infinite">Start</button>`):`<button disabled style="${lockBtn}">Start</button>`;
    const stopH=autoArmed?(ST.running?`<button id="od-stop" style="${stopBtn}">Stop</button>`:`<button disabled style="${lockBtn}">Stop</button>`):`<button disabled style="${lockBtn}">Stop</button>`;
    const runH=startH+stopH;
    const submitH=proceedRight?`<button id="od-proceed" title="Send this offer" style="${primBtn}">${stepLabel()} &rarr;</button>`:"";
    const leftLive=CFG.MODE==="manual"||overrideOn, rightLive=autoArmed;
    const railTx=overrideOn?"OVERRIDE &middot; MANUAL UNLOCKED":CFG.MODE==="manual"?"MANUAL LIVE":rightLabel+" LIVE";
    const rail=`<div style="text-align:center;font-size:9px;font-weight:700;letter-spacing:.05em;color:${overrideOn?T.danger:T.accent};margin-bottom:5px">${railTx}</div>`+
      `<div style="display:flex;gap:8px;margin-bottom:8px"><div style="flex:1;height:3px;border-radius:2px;background:${leftLive?(overrideOn?T.danger:T.accent):"transparent"};${leftLive?"":"border-bottom:2px dotted "+T.inputBorder}"></div><div style="flex:1;height:3px;border-radius:2px;background:${rightLive?T.accent:"transparent"};${rightLive?"":"border-bottom:2px dotted "+T.inputBorder}"></div></div>`;
    const step5 = stepCard(5,"Controls",
      rail+
      `<div style="display:flex;gap:8px">`+
        pane(leftState,"MANUAL",`<div style="display:flex;flex-direction:column;gap:6px">${nextH}${refillH}</div>`)+
        pane(rightState,rightLabel,`<div style="display:flex;flex-direction:column;gap:6px">${runH}${submitH}</div>`)+
      `</div>`+
      `<div style="margin-top:10px;border:1px solid ${T.border};border-radius:7px;padding:7px 8px"><div style="font-size:9px;font-weight:700;letter-spacing:.05em;color:${T.muted};text-align:center;margin-bottom:6px">RETURN / RESET</div><div style="display:flex;gap:6px"><button id="od-home" title="Return to the NEO Manage/Attach start page (clears the run pointer, keeps the tracker)" style="flex:1;padding:9px;background:${T.btnGrey};color:${T.btnGreyTx};border:0;border-radius:7px;cursor:pointer;font-weight:600;font-size:12px">Return to Start</button><button id="od-reset" title="Reset the run — clear the pointer and pause; the candidate tracker is kept" style="flex:1;padding:9px;background:${T.btnGrey};color:${T.btnGreyTx};border:0;border-radius:7px;cursor:pointer;font-weight:600;font-size:12px">Reset</button></div></div>`);

    // Middle strip: only what needs attention (note / error / flag / needs-skip). No IRC line or verbose body — the stat tracker below is the summary.
    // "note" is used sparingly: only where the helper is doing something on its own that would otherwise
    // look like NEO misbehaving (e.g. re-running the applicant search), so nobody thinks they broke it.
    const liveBlock =
      (state.note?`<div style="background:${T.card};border:1px solid ${T.border};border-radius:6px;padding:6px 8px;margin:0 0 6px;color:${T.muted};font-size:11px;line-height:1.4">${state.note}</div>`:"")+
      (state.error?`<div style="background:${COLORS.bad};color:#fff;border-radius:5px;padding:5px 7px;margin:0 0 6px"><b>!</b> ${state.error}</div>`:"")+
      (state.flagged?`<div style="color:${T.danger};margin-bottom:4px"><b>!</b> ${state.flagged}x "1.1" flagged</div>`:"")+
      (state.needSkip?`<button id="od-doskip" style="width:100%;margin-bottom:8px;padding:9px;background:${T.btnGrey};color:${T.btnGreyTx};border:0;border-radius:8px;cursor:pointer;font-weight:600">Skip (${state.needSkip}) &amp; next</button>`:"");

    p.innerHTML=
      `<div id="od-titlebar" style="margin:-10px -12px 10px -12px;padding:9px 12px;background:${T.panel};color:${T.text};border-bottom:1px solid ${T.border};display:flex;align-items:center;cursor:${docked?"default":"move"};user-select:none"><span style="flex:1;font-weight:600">NEO helper${masterSafety?"":` <span style="color:${T.danger};font-weight:700">&middot; SAFETY OFF</span>`}</span><button id="od-dock" title="${docked?"Switch to floating panel":"Dock to right edge"}" style="margin-right:8px;padding:3px 9px;background:${T.btnGrey};color:${T.btnGreyTx};border:0;border-radius:6px;cursor:pointer;font-weight:500;font-size:10px">${docked?"Float":"Dock"}</button><button id="od-theme" title="Switch to ${currentTheme==="light"?"dark":"light"} theme" style="margin-right:8px;padding:3px 9px;background:${T.btnGrey};color:${T.btnGreyTx};border:0;border-radius:6px;cursor:pointer;font-weight:500;font-size:10px">${currentTheme==="light"?"Dark":"Light"}</button><span style="color:${T.muted};font-size:10px;margin-right:8px">v${VERSION}</span><span id="od-hidebar" title="${minimised?"Restore":"Minimise"}" style="cursor:pointer;font-weight:600;color:${T.muted};padding:0 6px">${minimised?"&#43;":"&minus;"}</span></div>`+
      `<div style="${minimised?"display:none":""}">`+
      `<div style="text-align:center;margin-bottom:10px;color:${T.muted};font-size:11px"><span style="color:${ST.running?T.accent:T.muted}">&#9679;</span> ${ST.running?"Running":"Paused"} &middot; ${modeTitle} &middot; ${scopeTitle}${state.step?` &middot; ${esc(state.step)}`:""}</div>`+
      step1+step2+step3+step4+
      `</div>`+
      step5+
      liveBlock+
      `<div style="margin:10px 0;text-align:center;color:${T.muted};font-size:11px"><b style="color:${T.text}">${done}</b> done &middot; ${att} attached &middot; ${off} offered &middot; ${skp} skipped &middot; ${ST.cands.length} total</div>`+
      `<div style="text-align:center;font-weight:600;font-size:12px;margin:4px 0 6px">Candidates <span style="color:${T.muted};font-weight:400;font-size:11px">(A/O toggle &middot; at/of resume)</span></div>`+
      `<div id="od-clist" style="max-height:${minimised?"46vh":"170px"};overflow:auto;border:1px solid ${T.border};border-radius:6px;padding:4px">${list}</div>`+
      `<div style="${minimised?"display:none":""}">`+
      `<button id="od-csv" style="width:100%;margin-top:6px;padding:8px;background:${T.btnGrey};color:${T.btnGreyTx};border:0;border-radius:5px;cursor:pointer;font-weight:600">Export spreadsheet</button>`+
      `<div style="display:flex;gap:4px;margin-top:5px">
        <button id="od-ma" style="flex:1;padding:8px;background:${T.btnGrey};color:${T.btnGreyTx};border:0;border-radius:5px;cursor:pointer">${cc&&cc.added?"Unmark attached (A)":"Mark attached (A)"}</button>
        <button id="od-mo" style="flex:1;padding:8px;background:${T.btnGrey};color:${T.btnGreyTx};border:0;border-radius:5px;cursor:pointer">${cc&&cc.offered?"Unmark offered (O)":"Mark offered (O)"}</button>
        <button id="od-sk" style="padding:8px 10px;background:${T.btnGrey};color:${T.btnGreyTx};border:0;border-radius:5px;cursor:pointer">Skip</button></div>`+
      ""+
      `<div style="margin-top:8px;border:1px solid ${T.border};border-radius:6px;padding:7px 8px">
        <div style="font-weight:600;font-size:10px;letter-spacing:.06em;color:${T.muted};margin-bottom:5px;text-align:center">DEBUG</div>
        <div style="display:flex;gap:4px">
          <button id="od-log" style="flex:1;padding:7px;background:${T.btnGrey};color:${T.btnGreyTx};border:0;border-radius:5px;cursor:pointer">Log</button>
          <button id="od-copy" style="flex:1;padding:7px;background:${T.btnGrey};color:${T.btnGreyTx};border:0;border-radius:5px;cursor:pointer">Copy</button><button id="od-hr-test" style="flex:1;padding:7px;background:${T.btnGrey};color:${T.btnGreyTx};border:0;border-radius:5px;cursor:pointer">Test mailto</button></div>
        <div style="margin-top:6px;color:${T.muted};font-family:ui-monospace,monospace;font-size:10px">page=${detect()} oaf=${(pageName().split("/").pop())||"?"} &middot; skip=${CFG.SKIP_PASSTHROUGH?"on":"off"} &middot; mode=${CFG.MODE}</div></div>`+
      `<div style="margin-top:8px;text-align:center;font-size:11px;color:${T.text};background:${T.card};border:1px solid ${T.border};border-radius:7px;padding:8px 9px">Training or need help? <a href="mailto:Dacheng.gu@uts.edu.au?subject=NEO%20Open%20Day%20helper%20-%20training%20or%20help" style="color:${T.accent};text-decoration:none;font-weight:600">Dacheng.Gu@uts.edu.au</a></div>`+
      `<div style="margin-top:6px;text-align:center;color:${T.muted};font-family:ui-monospace,monospace;font-size:10px">v${VERSION} &middot; build ${BUILD}</div>`+
      `<div style="margin-top:3px;text-align:center;color:${T.muted};font-size:10px">Built &amp; supported by Dacheng Gu &middot; <a href="mailto:Dacheng.gu@uts.edu.au?subject=NEO%20Open%20Day%20helper" style="color:${T.accent};text-decoration:none">Dacheng.gu@uts.edu.au</a></div>`+
      `</div>`;
    document.body.appendChild(p);
    // ---- Batch B: right-side dock (reserve a column) vs floating panel ----
    document.body.style.transition="margin-right .2s ease";
    if(docked){
      Object.assign(p.style,{position:"fixed",top:"0",right:"0",left:"auto",height:"100vh",maxHeight:"100vh",width:"344px",borderRadius:"0",borderTop:"0",borderRight:"0",borderBottom:"0",borderLeft:"1px solid "+T.border});
      document.body.style.marginRight="344px";
    }else{
      document.body.style.marginRight="";
    }
    p.scrollTop=prevScroll;   // restore scroll position (Shift/mode toggles no longer jump to top)
    const $=id=>p.querySelector(id);
    // Live scroll window: keep the current candidate as the 2nd visible row in the inner list (~1 above, rest below). Inner list only — never p.scrollTop (panel scroll is preserved above).
    if(ST.cur!=null){ const clist=$("#od-clist"), cur=clist&&clist.querySelector('[data-ci="'+ST.cur+'"]');
      if(clist&&cur){ const rowH=cur.offsetHeight||22; clist.scrollTop=Math.max(0,(cur.getBoundingClientRect().top-clist.getBoundingClientRect().top)-rowH); } }
    $("#od-theme").onclick=()=>{ currentTheme=currentTheme==="light"?"dark":"light"; try{localStorage.setItem("NEO_OD_THEME",currentTheme);}catch(e){} render(state); };
    if($("#od-dock")) $("#od-dock").onclick=()=>{ docked=!docked; try{localStorage.setItem("NEO_OD_DOCK",docked?"1":"0");}catch(e){} render(state); };
    if($("#od-run")) $("#od-run").onclick=()=>{
      // A one-size-fits-all template can't start without knowing which vacancy it's for.
      if(askPending() && !promptAskIrc(PF.activeIrc)){ hrToast(`Tell the helper which IRC “${PF.activeIrc}” is for, then press Start.`); render(state); return; }
      if(CFG.MODE==="auto"&&masterSafety){ openFullAutoConfirm(); return; } ST.running=true; armScanIfNeeded(); save(); run(); };
    // Stop means stop — including the duplicate check, which drives itself independently of the run.
    if($("#od-stop")) $("#od-stop").onclick=()=>{ ST.running=false; ST.scan=null; cancelAuto(); save(); run(); };
    if($("#od-safety")) $("#od-safety").onchange=e=>{ masterSafety=e.target.checked; try{localStorage.setItem("NEO_OD_SAFE",masterSafety?"1":"0")}catch(_){} render(state); };
    $("#od-m-auto").onclick=()=>setMode("auto"); $("#od-m-semi").onclick=()=>setMode("semi"); $("#od-m-manual").onclick=()=>setMode("manual");
    $("#od-s-full").onclick=()=>setScope("full"); $("#od-s-add").onclick=()=>setScope("add"); $("#od-s-offer").onclick=()=>setScope("offer");
    $("#od-irc").onchange=e=>{ PF.activeIrc=e.target.value; savePF(); if(isAsk(PF.irc[PF.activeIrc])) promptAskIrc(PF.activeIrc); run(); };
    if($("#od-setirc")) $("#od-setirc").onclick=()=>{ promptAskIrc(PF.activeIrc); run(); };
    $("#od-editirc").onclick=()=>openEditor();
    if($("#od-sheet-open")) $("#od-sheet-open").onclick=()=>openSheet();
    if($("#od-watch")) $("#od-watch").onclick=()=>openWatcher();
    $("#od-home").onclick=()=>{ resetProcess(); goHome(); };
    $("#od-reset").onclick=()=>{ resetProcess(); run(); };
    $("#od-import").onclick=()=>{ const t=prompt("Paste candidate emails — one per line, commas or semicolons, or an Excel column (CSV is fine):",""); if(t!=null){ const n=importEmails(t);
      alert(`${n.add} new, ${n.re} re-added (tracked, not treated as secondary).`);
      // A fresh list plus a chosen vacancy is exactly when the duplicate check is worth doing: offer it
      // now rather than discovering halfway through the run that half of them were already attached.
      const irc=activeIrc()||PF.activeIrc||"";
      if(n.add && irc && !rosFor(irc).complete && CFG.SCOPE!=="offer" &&
         confirm(`Check ${irc} for people who are already attached?\n\nThis reads the vacancy's applicant list in NEO and marks anyone who is already there, so nobody is attached twice.\n\nNothing is attached or sent by the check itself.`)){
        ST.scan={irc,p:0}; logEv("","scan",`checking who is already attached to ${irc} (after import)`); save(); }
      run(); } };
    if($("#od-resume")) $("#od-resume").onclick=()=>pickResumeCSV();
    if($("#od-dupcheck")) $("#od-dupcheck").onclick=()=>{
      // While it's reading, the same button stops it. Nothing to undo — the check only reads.
      if(ST.scan){ ST.scan=null; cancelAuto(); logEv("","scan","duplicate check stopped"); save(); run(); return; }
      const irc=activeIrc()||PF.activeIrc||"";
      if(!irc){ alert("Pick a vacancy (IRC) in STEP 2 first, then check for duplicates."); return; }
      rosReset(); ST.scan={irc,p:0}; logEv("","scan",`checking who is already attached to ${irc} (asked for)`); save(); run(); };
    $("#od-csv").onclick=()=>downloadBytes("NEO Open Day - Offer Tracker (export).xlsx", trackerXLSX(), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    $("#od-log").onclick=()=>download("neo-run-log.json", JSON.stringify(ST.log,null,2), "application/json");
    $("#od-copy").onclick=()=>{ navigator.clipboard&&navigator.clipboard.writeText(trackerCSV()); };
    if($("#od-hr-test")) $("#od-hr-test").onclick=()=>forwardToHR();
    $("#od-ma").onclick=()=>{ const c=curCand(); if(c){ c.added?unmarkAdded(c.email):markAdded(c.email); run(); } };
    $("#od-mo").onclick=()=>{ const c=curCand(); if(c){ c.offered?unmarkOffered(c.email):markOffered(c.email); run(); } };
    const odPulse=(sel,on)=>p.querySelectorAll(sel).forEach(el=>{ el.style.animation=on?"od-pulse 1s ease-in-out infinite":""; });
    if($("#od-ma")){ $("#od-ma").onmouseenter=()=>odPulse("button[data-ta]",true); $("#od-ma").onmouseleave=()=>odPulse("button[data-ta]",false); }
    if($("#od-mo")){ $("#od-mo").onmouseenter=()=>odPulse("button[data-to]",true); $("#od-mo").onmouseleave=()=>odPulse("button[data-to]",false); }
    $("#od-sk").onclick=()=>{ const c=curCand(); if(c){ const why=prompt("Skip reason (e.g. no match / duplicate):","no match"); if(why!=null){skipCand(c.email,why);run();} } };
    if($("#od-doskip")) $("#od-doskip").onclick=()=>{ const c=curCand(); if(c){skipCand(c.email,state.needSkip);run();} };
    if($("#od-proceed")) $("#od-proceed").onclick=()=>{
      const fire=()=>{ if(goEl) goEl.click(); else goHome(); };
      // The Shift override must not be a way round the Full-auto gate. On the final Submit, in Full auto,
      // with Master Safety ON, ask first — the same 3-second confirm Start uses.
      if(isSubmitStep && CFG.MODE==="auto" && masterSafety){ openSubmitConfirm(fire); return; }
      fire(); };
    if($("#od-refill")) $("#od-refill").onclick=()=>run();
    if($("#od-clearall")) $("#od-clearall").onclick=()=>{ clearArm=true; render(state); };
    if($("#od-clearno")) $("#od-clearno").onclick=()=>{ clearArm=false; render(state); };
    if($("#od-clearyes")) $("#od-clearyes").onclick=()=>{ ST.cands=[]; ST.cur=null; ST.force=null; clearArm=false; logEv("","clearall","cleared all candidate emails"); save(); run(); };
    // "Hide overlay" removed in v3.31. It never hid the panel: it removed #neo-od-layer (the
    // highlight layer that draws the yellow/green boxes on NEO's own fields), leaving the panel on
    // screen and quietly killing the highlights for the rest of the session. The real ways to get
    // the panel out of the way are the "−" in the title bar and the Dock/Float toggle.
    p.querySelectorAll("button[data-a]").forEach(b=>b.onclick=()=>{ ST.cur=+b.dataset.a; ST.force="attach"; save(); run(); });
    p.querySelectorAll("button[data-o]").forEach(b=>b.onclick=()=>{ ST.cur=+b.dataset.o; ST.force="offer"; save(); run(); });
    p.querySelectorAll("button[data-ta]").forEach(b=>b.onclick=()=>{ const c=ST.cands[+b.dataset.ta]; if(c){ c.added=!c.added; logEv(c.email,c.added?"added":"unadded","toggled in list"); save(); run(); } });
    p.querySelectorAll("button[data-to]").forEach(b=>b.onclick=()=>{ const c=ST.cands[+b.dataset.to]; if(c){ c.offered=!c.offered; logEv(c.email,c.offered?"offered":"unoffered","toggled in list"); save(); run(); } });
    p.querySelectorAll("button[data-r]").forEach(b=>b.onclick=()=>{ const i=+b.dataset.r,c=ST.cands[i]; if(!c)return; c.skip=false; c.note=""; ST.cur=i; ST.force=null;
      // resume on this email — but Full auto (with Master Safety on) must go through the SAME 3s confirm gate as Start, never straight to a send
      if(!isManual()&&!(CFG.MODE==="auto"&&masterSafety)) ST.running=true;
      logEv(c.email,"retry","manual retry — proceed"); save(); run();
      if(CFG.MODE==="auto"&&masterSafety) openFullAutoConfirm(); });
    if(!docked) makeDraggable(p, p.querySelector("#od-titlebar"));
    p.querySelector("#od-hidebar").onclick=()=>{ minimised=!minimised; try{localStorage.setItem("NEO_OD_MIN",minimised?"1":"0")}catch(e){}; render(state); };
    // minimised: the display:none wrappers above keep only the titlebar, §5 Controls, the stat tracker and the candidates list visible.
  }

  // ---------------- run ----------------
  function run(){ clearOutlines(); layer.innerHTML=""; goEl=null; goLabel=""; let state;
    try{ const pg=detect();
      const perr = isManual()?null:pageError();
      // NEO already has a live offer for this person. Do NOT create a second one and do NOT touch the
      // existing one — someone may have worked on it. Log it, leave it alone, and move on; they appear
      // in the end-of-run CSV so a human can check the offer that is already there.
      if(perr && /active offer exists for this application/i.test(perr.msg||"")){
        const c=curCand();
        if(c){ skipCand(c.email,"offer already exists — not changed"); logEv(c.email,"offer-exists",perr.msg); }
        hi(homeLink(),"MANAGE/ATTACH APPLICANT (next candidate)"); autoHome();
        state={step:"Offer already exists", cand:c?c.email:"",
          error:`NEO already has an <b>active offer</b> for ${c?esc(c.email):"this application"}. The helper has <b>not</b> changed it. Logged for follow-up${ST.running?" — moving on to the next candidate.":"; press <b>Next Step</b> or Start to carry on."}`};
      }
      else if(perr && !/CONFIRM/.test(pg)){
        // NEO threw an error on this page. Full auto: log it against the candidate and move on so a
        // single bad record never stalls the batch. Semi: surface it so the operator fixes NEO or skips.
        const c=curCand();
        if(c && CFG.MODE==="auto" && ST.running){
          skipCand(c.email,"NEO error: "+perr.msg); logEv(c.email,"error",perr.msg);
          hi(homeLink(),"HOME — next candidate (after NEO error)"); autoHome();
          state={step:"NEO error — skipped", cand:c.email, error:`NEO said: &ldquo;${esc(perr.msg)}&rdquo;. Logged as an error; moving on to the next candidate.`};
        } else {
          state={step:"NEO error", cand:c?c.email:"", error:`NEO said: &ldquo;${esc(perr.msg)}&rdquo;.${c?" Fix it in NEO, then retry — or Skip &amp; next.":""}`, needSkip: c?"NEO error":null};
        }
      }
      // The duplicate check owns the wheel while it is armed. It only reads NEO's applicant list, so it
      // runs ahead of Manual too — in Manual it highlights and you press the buttons yourself.
      else if(ST.scan) state=hScan(pg);
      else if(isManual()){
        // Manual = fill the Offer Basic Details fields only. No ticking, clicking or advancing.
        if(pg==="OFFER_BASIC") state=hOfferBasic();
        else state={step:"Manual — fill only", page:pg, body:"Manual mode fills the <b>Offer Basic Details</b> fields only. Navigate NEO yourself; I'll fill when you reach that page. <b>Re-fill fields</b> reapplies them."};
      }
      else if(pg==="ALREADY_APPLIED") state=hAlreadyApplied();
      else if(pg==="HUB") state=hHub();
      else if(pg==="SELECT") state=hSelectCand();
      else if(pg==="APPLY_CAND") state=hPass("Candidate Details (2/4)");
      else if(pg==="APPLY_ADDL") state=hPass("Additional Information (3/4)");
      else if(pg==="APPLY_REVIEW") state=hApplyReview();
      else if(pg==="APPLY_CONFIRM") state=hApplyConfirm();
      else if(pg==="VIEW_APPLICANTS") state=hViewApplicants();
      else if(pg==="OFFER_BASIC") state=hOfferBasic();
      else if(pg==="OFFER_COMP") state=hPass("Compensation (2/3)");
      else if(pg==="OFFER_REVIEW") state=hOfferReview();
      else if(pg==="OFFER_CONFIRM") state=hOfferConfirm();
      else state={step:"idle",body:"Waiting — open Manage or Attach Applicant to begin."};
    }catch(err){ console.error("[NEO helper]",err); state={step:"ERROR",error:(err&&err.message)||String(err)}; }
    render(state);
    hookTitle();
    captureHome();
  }
  run();
})();
