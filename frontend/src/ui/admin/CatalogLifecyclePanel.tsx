import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, View } from "react-native";
import { Button, Checkbox, Input, Modal, ReferenceSelect, Text } from "@/src/ui";
import { useTheme } from "@/src/providers";
import { organizationProductApi, type OrganizationProduct, type OrganizationProductCatalog } from "@/src/data/api/organization-product-api";
import { catalogLifecycleApi, type BasicCatalogLifecycleAction, type ProviderCatalogLifecycleAction, type CatalogLifecycleAction, type CatalogLifecyclePreview, type CatalogLifecycleHistory, type CatalogLifecycleDiscovery, type CatalogLifecycleProviderReview, type CatalogLifecycleProductSelection, type CatalogLifecyclePosProduct, type CatalogLifecycleDestination, type CatalogLifecycleResult } from "@/src/data/api/catalog-lifecycle-api";
import { organizationPoyntOperationalApi } from "@/src/data/api/platform-poynt-payment-api";
import { classifyProductMatch } from "./product-link-matching";

type Props = {
  organizationId: string; storeId: string; catalogs: OrganizationProductCatalog[];
  integrations: { id: string; name: string; active: boolean }[];
  storeName: (id: string) => string; selectedCatalogId?: string | null;
  selectedIntegrationId?: string | null; disabled?: boolean; onChanged: () => Promise<void>;
};
const actionLabel: Record<CatalogLifecycleAction, string> = { LINK: "Link Catalog", UNLINK: "Unlink Catalog", REPLACE: "Replace Catalog", ACTIVATE: "Activate Catalog", DEACTIVATE: "Deactivate Catalog", RESTORE: "Restore Catalog" };
const pendingLabel: Record<string, string> = { commerce: "Commerce transactions", redemptions: "Redemptions", fulfillments: "Orders", intents: "Payment intents", attempts: "Terminal payment attempts", paymentAttempts: "Payment attempts", financialExceptions: "Financial exceptions" };
const keyOf = (p: { externalProductId: string; externalVariantId?: string | null }) => JSON.stringify([p.externalProductId,p.externalVariantId ?? null]);
const price = (minor: number, currency: string) => `${currency} ${(minor/100).toFixed(2)}`;
const normalized = (s?: string | null) => s?.trim().toLowerCase() ?? "";
const PAGE = 25;
export default function CatalogLifecyclePanel({ organizationId, storeId, catalogs, integrations, storeName, selectedCatalogId, selectedIntegrationId, disabled, onChanged }: Props) {
  const theme = useTheme();
  const [open,setOpen]=useState(false);
  const [help,setHelp]=useState<string | null>(null);
  const [integrationId,setIntegrationId]=useState("");
  const [catalogId,setCatalogId]=useState("");
  const [eligibleIds,setEligibleIds]=useState<string[]>([]);
  const [restoreAvailable,setRestoreAvailable]=useState(false);
  const [checkingEligibility,setCheckingEligibility]=useState(false);
  const [action,setAction]=useState<BasicCatalogLifecycleAction | null>(null);
  const [review,setReview]=useState<CatalogLifecyclePreview | null>(null);
  const [providerReview,setProviderReview]=useState<CatalogLifecycleProviderReview | null>(null);
  const [discovery,setDiscovery]=useState<CatalogLifecycleDiscovery | null>(null);
  const [history,setHistory]=useState<CatalogLifecycleHistory[] | null>(null);
  const [historyMore,setHistoryMore]=useState(false);
  const [products,setProducts]=useState<OrganizationProduct[]>([]);
  const [decisions,setDecisions]=useState<Record<string,CatalogLifecycleProductSelection>>({});
  const [search,setSearch]=useState("");
  const [unreviewed,setUnreviewed]=useState(false);
  const [page,setPage]=useState(0);
  const [linking,setLinking]=useState("");
  const [linkSearch,setLinkSearch]=useState("");
  const [approved,setApproved]=useState(false);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState<string>();
  const [success,setSuccess]=useState<string>();
  const request=useRef(0);
  const inFlight=useRef(false);
  const scope=useRef(""); scope.current=`${organizationId}:${storeId}`;
  const clearReview=()=>{setHelp(null);setAction(null);setReview(null);setProviderReview(null);setProducts([]);setDecisions({});setLinking("");setLinkSearch("");setSearch("");setPage(0);setUnreviewed(false);setApproved(false);setHistory(null);setHistoryMore(false);};
  const reset=()=>{setHelp(null);request.current++;clearReview();setDiscovery(null);setRestoreAvailable(false);setError(undefined);setSuccess(undefined);};
  useEffect(()=>{reset();setOpen(false);},[organizationId,storeId]);
  const providerCatalogs=catalogs.filter(c=>!!c.integrationConfigurationId && !!c.externalCatalogId && (c.provider?.toUpperCase()==="POYNT" || integrations.some(i=>i.id===c.integrationConfigurationId)));
  const catalog=providerCatalogs.find(c=>c.productCatalogId===catalogId);
  const currentCatalog=providerCatalogs.find(c=>c.productCatalogId===selectedCatalogId);
  const eligibleIntegrations=integrations.filter(i=>i.active&&eligibleIds.includes(i.id));
  const matchingDiscovery=discovery && providerCatalogs.find(c=>c.integrationConfigurationId===discovery.integrationId && c.externalCatalogId===discovery.externalCatalogId);
  const close=()=>{if(inFlight.current)return;reset();setOpen(false);};
  const report=(result:CatalogLifecycleResult)=>{setSuccess(`${actionLabel[result.action]} completed. ${result.retiredMappings.length} mappings retired; ${result.expiredPreviews} old previews expired.${result.syncResult?` ${result.syncResult.createdCount} Memgine products created; ${result.syncResult.mappedCount} mappings synchronized.`:""}`);};
  const run=async (work:(token:number)=>Promise<void>)=>{
    if(inFlight.current)return;
    inFlight.current=true;setBusy(true);setError(undefined);const token=++request.current;
    try{await work(token);}catch(e){if(token===request.current)setError(e instanceof Error?e.message:"Catalog operation failed.");}
    finally{inFlight.current=false;setBusy(false);}
  };
  const beginReview=async(next:BasicCatalogLifecycleAction,target=catalog)=>{
    if(!target||disabled)return;setCatalogId(target.productCatalogId);clearReview();setSuccess(undefined);setAction(next);
    await run(async token=>{
      const result=await catalogLifecycleApi.preview(organizationId,target.productCatalogId,next==="UNLINK"?storeId:null);
      if(token!==request.current)return;
      if(!result.success)throw new Error(result.error?.message??"Unable to review catalog impact.");
      if(result.data.organizationId!==organizationId||result.data.catalogId!==target.productCatalogId||(next==="UNLINK"&&(result.data.storeId!==storeId||result.data.selectedCatalogId!==target.productCatalogId)))throw new Error("This catalog is not linked to the selected Store.");
      if(next==="ACTIVATE"&&result.data.active||next==="DEACTIVATE"&&!result.data.active)throw new Error("Catalog state changed. Refresh the catalog list.");
      setReview(result.data);
    });
  };
  const pending=Object.entries((providerReview?.databaseReview.impact??review)?.pending??{}).filter(([,n])=>n>0);
  const applyBasic=async()=>{
    if(!review||!action||!catalog||disabled||pending.length||!approved||inFlight.current)return;
    const r=review,a=action;
    await run(async token=>{
      setReview(null);setApproved(false);
      const result=await catalogLifecycleApi.apply(organizationId,catalogId,{action:a,storeId:a==="UNLINK"?storeId:null,reviewToken:r.reviewToken,approved:true});
      if(token!==request.current)return;
      if(!result.success)throw new Error(`${result.error?.message??"Catalog change was not confirmed."} Review history and refresh before retrying.`);
      report(result.data);setAction(null);setDiscovery(null);
      try{await onChanged();setOpen(false);}catch{setError("Change completed, but refresh failed. Reload Products & Catalogs.");}
    });
  };
  const openPanel=()=>{
    reset();setEligibleIds([]);setIntegrationId("");setCatalogId(selectedCatalogId??"");setCheckingEligibility(true);setOpen(true);
    void run(async token=>{
      try {
        const active=integrations.filter(i=>i.active);
        const results=await Promise.allSettled(active.map(async i=>({id:i.id,result:await organizationPoyntOperationalApi.configurations(organizationId,i.id)})));
        if(token!==request.current)return;
        const ids=results.flatMap(r=>r.status==="fulfilled"&&r.value.result.success&&r.value.result.data.some(c=>c.storeId===storeId&&c.terminalBindings.some(b=>b.active))?[r.value.id]:[]);
        setEligibleIds(ids);
        setIntegrationId(selectedIntegrationId&&ids.includes(selectedIntegrationId)?selectedIntegrationId:ids.length===1?ids[0]:"");
        if(results.some(r=>r.status==="rejected"||!r.value.result.success))setError("Some POS integrations could not be verified. Only verified Store assignments are shown.");
      } finally {setCheckingEligibility(false);}
    });
  };
  const checkRestoration=async(target:OrganizationProductCatalog,token:number)=>{
    const impact=await catalogLifecycleApi.preview(organizationId,target.productCatalogId,storeId);
    if(token!==request.current)return;
    if(!impact.success)throw new Error(impact.error?.message??"Unable to check catalog status.");
    if(impact.data.selectedCatalogId&&impact.data.selectedCatalogId!==target.productCatalogId)return;
    // History is authoritative for RESTORE, including catalogs with no retired products.
    let cursor:{recordedAt:string;actionId:string}|undefined;
    while(token===request.current){
      const h=await catalogLifecycleApi.history(organizationId,target.productCatalogId,cursor);
      if(token!==request.current)return;
      if(!h.success)throw new Error(h.error?.message??"Unable to check catalog history.");
      if(h.data.some(x=>x.storeId===storeId&&((x.action==="UNLINK"&&x.catalogId===target.productCatalogId)||(x.action==="REPLACE"&&x.previousCatalogId===target.productCatalogId)))){setRestoreAvailable(true);return;}
      if(impact.data.mappings.some(m=>m.storeId===storeId&&!m.removed&&!!m.retiredBy&&!m.active)){setRestoreAvailable(true);return;}
      if(h.data.length<50)return;
      const last=h.data[h.data.length-1];if(cursor?.actionId===last.actionId)return;cursor={recordedAt:last.recordedAt,actionId:last.actionId};
    }
  };
  const discover=async()=>{
    if(!storeId||!integrationId||disabled||inFlight.current)return;clearReview();setDiscovery(null);setRestoreAvailable(false);setSuccess(undefined);
    await run(async token=>{
      const result=await catalogLifecycleApi.discover(organizationId,integrationId,storeId);
      if(token!==request.current)return;
      if(!result.success)throw new Error(result.error?.message??"Unable to discover the Store POS catalog.");
      setDiscovery(result.data);
      const existing=providerCatalogs.find(c=>c.integrationConfigurationId===integrationId&&c.externalCatalogId===result.data.externalCatalogId);
      setCatalogId(existing?.productCatalogId??"");
      if(existing)await checkRestoration(existing,token);
    });
  };
  const registerCatalog=async()=>{
    if(!discovery||matchingDiscovery||disabled||inFlight.current)return;
    const discovered=discovery;
    await run(async token=>{
      const result=await organizationProductApi.saveCatalog(organizationId,{catalogName:discovered.catalogName,integrationConfigurationId:discovered.integrationId,externalCatalogId:discovered.externalCatalogId,active:true});
      if(token!==request.current)return;
      if(!result.success)throw new Error(result.error?.message??"Catalog registration was not confirmed. Refresh before retrying.");
      setCatalogId(result.data.productCatalogId);setSuccess("Memgine catalog registered. The Store association has not changed.");
      await onChanged();
    });
  };
  const beginProvider=async(next:ProviderCatalogLifecycleAction,target=catalog)=>{
    if(!target?.integrationConfigurationId||!storeId||disabled||inFlight.current)return;
    setCatalogId(target.productCatalogId);
    clearReview();setSuccess(undefined);
    await run(async token=>{
      const [result,existing]=await Promise.all([catalogLifecycleApi.reviewProducts(organizationId,target.integrationConfigurationId!,target.productCatalogId,storeId,next),organizationProductApi.products(organizationId)]);
      if(token!==request.current)return;
      if(!result.success)throw new Error(result.error?.message??"Unable to review provider catalog.");
      if(!existing.success)throw new Error(existing.error?.message??"Unable to load Memgine products.");
      if(result.data.catalogId!==target.productCatalogId||result.data.integrationId!==target.integrationConfigurationId||result.data.storeId!==storeId||result.data.action!==next)throw new Error("Catalog review context changed.");
      setProducts(existing.data.filter(p=>p.active&&p.organizationId===organizationId&&p.versionNo>0));setProviderReview(result.data);
    });
  };
  const mappings=useMemo(()=>{
    const map=new Map<string,CatalogLifecycleDestination[]>();
    for(const m of providerReview?.databaseReview.destinationMappings??[]){const key=keyOf(m);map.set(key,[...(map.get(key)??[]),m]);}
    return map;
  },[providerReview]);
  const canKeep=(m:CatalogLifecycleDestination)=>m.productActive&&(m.active||!!m.retiredBy&&providerReview?.action!=="LINK")&&m.snapshots.filter(s=>s.active||!!s.retiredBy&&s.retiredBy===m.retiredBy).length===1;
  const choose=(p:CatalogLifecyclePosProduct,decision:CatalogLifecycleProductSelection["decision"],target?:OrganizationProduct)=>{
    if(inFlight.current)return;
    const id=keyOf(p),existing=mappings.get(id)??[];
    if(decision==="KEEP"&&(existing.length!==1||!canKeep(existing[0])))return;
    if(decision!=="KEEP"&&existing.length)return;
    if(decision==="LINK"&&!target)return;
    setDecisions(old=>({...old,[id]:{externalProductId:p.externalProductId,externalVariantId:p.externalVariantId??null,decision,...(target?{productId:target.productId,productVersion:target.versionNo}:{})}}));setApproved(false);setLinking("");
  };
  const all=providerReview?.products??[];
  const filtered=all.filter(p=>(!unreviewed||!decisions[keyOf(p)])&&(!search.trim()||[p.productName,p.externalSku,p.shortCode,...p.externalCategories.map(c=>c.categoryName)].some(s=>normalized(s).includes(normalized(search)))));
  const setBulk=(rows:CatalogLifecyclePosProduct[],kind:"CREATE"|"KEEP")=>{
    if(inFlight.current)return;
    setDecisions(old=>{const next={...old};for(const p of rows){const key=keyOf(p),existing=mappings.get(key)??[];if(kind==="CREATE"&&!existing.length||kind==="KEEP"&&existing.length===1&&canKeep(existing[0]))next[key]={externalProductId:p.externalProductId,externalVariantId:p.externalVariantId??null,decision:kind};}return next;});setApproved(false);setPage(0);
  };
  const counts={create:Object.values(decisions).filter(d=>d.decision==="CREATE").length,link:Object.values(decisions).filter(d=>d.decision==="LINK").length,keep:Object.values(decisions).filter(d=>d.decision==="KEEP").length};
  const selectedCount=counts.create+counts.link+counts.keep;
  const covered=new Set(Object.entries(decisions).flatMap(([key,d])=>d.decision==="LINK"&&d.productId?[d.productId]:d.decision==="KEEP"&&mappings.get(key)?.[0]?.productId?[mappings.get(key)![0].productId!]:[]));
  const unavailable=(providerReview?.databaseReview.affectedProducts??[]).filter(p=>(p.benefitCount>0||p.offerCount>0)&&!covered.has(p.productId));
  const applyProvider=async()=>{
    if(!providerReview||disabled||pending.length||!approved||selectedCount!==all.length||!all.length||inFlight.current)return;
    const r=providerReview, selections=all.map(p=>decisions[keyOf(p)]);
    await run(async token=>{
      setProviderReview(null);setApproved(false);setLinking("");
      const result=await catalogLifecycleApi.applyProducts(organizationId,r.integrationId,r.catalogId,{storeId:r.storeId,action:r.action,catalogReviewToken:r.databaseReview.catalogReviewToken,providerToken:r.providerToken,approved:true,selections});
      if(token!==request.current)return;
      if(!result.success)throw new Error(`${result.error?.message??"Catalogue change was not confirmed."} Review history and refresh before retrying.`);
      report(result.data);setDecisions({});setDiscovery(null);
      try{await onChanged();setOpen(false);}catch{setError("Change completed, but refresh failed. Reload Products & Catalogs.");}
    });
  };
  const readHistory=async(append=false,target=catalog)=>{
    if(!target||inFlight.current)return;setCatalogId(target.productCatalogId);
    const previous=append?history??[]:[],last=previous[previous.length-1];clearReview();
    await run(async token=>{
      const result=await catalogLifecycleApi.history(organizationId,target.productCatalogId,last&&append?{recordedAt:last.recordedAt,actionId:last.actionId}:undefined);
      if(token!==request.current)return;
      if(!result.success)throw new Error(result.error?.message??"Unable to load history.");
      setHistory([...previous,...result.data]);setHistoryMore(result.data.length===50);
    });
  };
  const linkCandidates=(p:CatalogLifecyclePosProduct)=>{
    const query=normalized(linkSearch);
    const matches=products.filter(target=>!query||[target.productName,target.sku,target.shortCode,target.productCode,target.catalogName].some(s=>normalized(s).includes(query))).map(target=>({target,evidence:classifyProductMatch({name:p.productName,sku:p.externalSku,shortCode:p.shortCode,categories:p.externalCategories.map(c=>c.categoryName??""),hasVariant:!!p.externalVariantId,active:true},{names:[target.productName],skus:[target.sku??""],shortCodes:[target.shortCode??""],categories:[target.categoryName??""],hasVariant:false,alreadyLinkedInSourceStore:false})}));
    return matches.sort((a,b)=>Number(b.evidence.relevant)-Number(a.evidence.relevant)||a.target.productName.localeCompare(b.target.productName)).filter(x=>query||x.evidence.relevant).slice(0,30);
  };
  const panelStyle={gap:theme.spacing.sm,borderWidth:1,borderColor:theme.colors.border,padding:theme.spacing.md,borderRadius:theme.radius.md};
  const actualPage=Math.min(page,Math.max(0,Math.ceil(filtered.length/PAGE)-1));
  const reviewBusy=busy||!!disabled;
  const actionRow=(label:string,description:string,onPress:()=>void,options:{primary?:boolean;danger?:boolean;disabled?:boolean}={})=><View style={{gap:theme.spacing.xs}}>
    <View style={{flexDirection:"row",alignItems:"center",gap:theme.spacing.sm}}>
      <View style={{flex:1,minWidth:0}}>
        <Button label={label} size="sm" variant={options.primary?"primary":"outline"} disabled={options.disabled??reviewBusy} onPress={()=>{setHelp(null);onPress();}}/>
      </View>
      <Pressable accessibilityRole="button" accessibilityLabel={`About ${label}`} accessibilityHint="Shows what this action does without changing the catalog" accessibilityState={{expanded:help===label}} onPress={()=>setHelp(old=>old===label?null:label)} hitSlop={6} style={{width:36,height:36,alignItems:"center",justifyContent:"center",borderRadius:18,borderWidth:1,borderColor:theme.colors.border}}>
        <Text variant="bodyStrong" color="textMuted">ⓘ</Text>
      </Pressable>
    </View>
    {help===label?<View style={{borderLeftWidth:2,borderColor:theme.colors.border,paddingLeft:theme.spacing.sm,paddingVertical:theme.spacing.xs}}><Text color={options.danger?"danger":"textMuted"}>{description}</Text></View>:null}
  </View>;
  const matchesCurrent=!!currentCatalog&&matchingDiscovery?.productCatalogId===currentCatalog.productCatalogId;
  return <View style={{gap:theme.spacing.sm}}>
    <Button label="Manage POS Catalog" variant="outline" disabled={disabled||!storeId||(!integrations.length&&!providerCatalogs.length)} onPress={openPanel}/>
    <Modal visible={open} onClose={close} title="Manage POS Catalog" scrollable>
      <View style={{gap:theme.spacing.md}}>
        <Text variant="bodyStrong">{storeName(storeId)}</Text>
        {!review&&!providerReview&&history===null?<>
          <View style={panelStyle}>
            <Text color="textMuted">Current Memgine catalog</Text>
            <Text variant="bodyStrong">{currentCatalog?.catalogName??(selectedCatalogId?"Catalog unavailable":"No catalog linked")}</Text>
            {currentCatalog?<><Text color={currentCatalog.active?"success":"textMuted"}>{currentCatalog.active?"Active":"Inactive"} · Linked to this Store</Text><Text color="textMuted">POS: {integrations.find(i=>i.id===currentCatalog.integrationConfigurationId)?.name??currentCatalog.integrationName??"—"}</Text></>:null}
          </View>
          {checkingEligibility?<Text color="textMuted">Checking Store terminal assignments…</Text>:eligibleIntegrations.length===0?<Text color="textMuted">No verified POS integration with an active terminal is available for this Store.</Text>:<>
            {eligibleIntegrations.length>1?<ReferenceSelect label="POS integration" items={eligibleIntegrations} value={integrationId} getItemId={i=>i.id} renderItemLabel={i=>i.name} onChange={id=>{if(!inFlight.current){reset();setIntegrationId(id);}}} disabled={busy}/>:currentCatalog?.integrationConfigurationId!==eligibleIntegrations[0].id?<Text color="textMuted">POS integration: {eligibleIntegrations[0].name}</Text>:null}
            {actionRow("Check POS Catalog","Reads the catalog currently assigned to the POS terminal and checks whether it matches Memgine. No catalog, product or Store assignment is changed.",()=>void discover(),{primary:!discovery,disabled:reviewBusy||!integrationId})}
          </>}
          {discovery?<View style={panelStyle}>
            <Text color={matchesCurrent?"success":"textMuted"} variant="bodyStrong">{matchesCurrent?"✓ POS catalog matches current assignment":currentCatalog?"Different POS catalog detected":"POS catalog detected"}</Text>
            <Text variant="bodyStrong">{discovery.catalogName}</Text><Text color="textMuted">{discovery.activeProductCount} active POS products</Text>
            {!matchingDiscovery?<><Text color="textMuted">Register this catalog before linking it.</Text>{actionRow("Register Catalog","Creates the catalog record in Memgine. It does not link the catalog to this Store or replace its existing assignment.",()=>void registerCatalog(),{primary:true})}</>:!matchingDiscovery.active?actionRow("Activate Catalog","Opens an impact preview before enabling this catalog for all linked Stores. Retired product mappings are not automatically restored.",()=>void beginReview("ACTIVATE",matchingDiscovery),{primary:true}):selectedCatalogId&&selectedCatalogId!==matchingDiscovery.productCatalogId?actionRow("Replace Catalog","Opens a product and price approval screen. Confirmation switches this Store to the discovered catalog without first unlinking it. Existing Store and terminal assignments are retained.",()=>void beginProvider("REPLACE",matchingDiscovery),{primary:true}):restoreAvailable?actionRow("Restore Catalog","Opens a product and price approval screen for restoring previously retired mappings. Confirmation preserves approved existing Memgine product identities.",()=>void beginProvider("RESTORE",matchingDiscovery),{primary:true}):!selectedCatalogId?actionRow("Link Catalog","Opens a product approval screen before connecting this catalog to the Store. No assignment changes until confirmation.",()=>void beginProvider("LINK",matchingDiscovery),{primary:true}):null}
          </View>:null}
          {currentCatalog?<View style={{gap:theme.spacing.sm,borderTopWidth:1,borderColor:theme.colors.border,paddingTop:theme.spacing.md}}>
            <Text variant="bodyStrong">Catalog management</Text>
            {actionRow("Unlink Catalog","Opens an impact preview. Confirmation disconnects this catalog only from this Store and retires affected mappings. Other Stores, existing products and terminal assignments are retained.",()=>void beginReview("UNLINK",currentCatalog))}
            {actionRow(currentCatalog.active?"Deactivate Catalog":"Activate Catalog",currentCatalog.active?"Opens an impact preview for all linked Stores. Confirmation deactivates the catalog and retires affected mappings across those Stores. Existing products and transaction history are retained.":"Opens an impact preview before activating this catalog across linked Stores. Retired mappings still need approved restoration.",()=>void beginReview(currentCatalog.active?"DEACTIVATE":"ACTIVATE",currentCatalog),{danger:currentCatalog.active})}
            {actionRow("Catalog History","Shows recorded catalog changes, affected Stores and mapping outcomes. This is read-only.",()=>void readHistory(false,currentCatalog),{disabled:busy})}
          </View>:matchingDiscovery?actionRow("Catalog History","Shows recorded catalog changes and mapping outcomes. This is read-only.",()=>void readHistory(false,matchingDiscovery),{disabled:busy}):null}
        </>:null}
        {busy?<Text color="textMuted">Checking or applying catalog information…</Text>:null}
        {error?<Text color="danger">{error}</Text>:null}{success?<Text color="success">{success}</Text>:null}
        {review&&action?<View style={panelStyle}>
          <Text variant="bodyStrong">{actionLabel[action]} — Impact</Text><Text>Affected Stores: {review.stores.map(storeName).join(", ")||"None"}</Text>
          <Text>Mappings in review: {review.mappings.filter(m=>!m.removed).length} ({review.mappings.filter(m=>m.active&&!m.removed).length} active)</Text>
          <Text color="textMuted">{action==="ACTIVATE"?"Activation does not restore retired product mappings. Check the POS catalog to restore products for each Store.":"Active affected mappings are retired, not deleted. Membership benefits keep their product IDs but affected products may become unavailable until mapped again."}</Text>
          {pending.length?<View><Text color="danger" variant="bodyStrong">Resolve pending work before applying.</Text>{pending.map(([key,n])=><Text key={key}>{pendingLabel[key]??key}: {n}</Text>)}</View>:<Text color="textMuted">No pending work reported. The server checks again when applying.</Text>}
          <Checkbox value={approved} label="I have reviewed the impact and approve this catalog change." onValueChange={setApproved}/>
          <Button label={`Confirm ${actionLabel[action]}`} disabled={reviewBusy||pending.length>0||!approved} onPress={()=>void applyBasic()}/>
          <Button label="Cancel" variant="outline" disabled={busy} onPress={clearReview}/>
        </View>:null}
        {providerReview?<View style={panelStyle}>
          <Text variant="bodyStrong">{actionLabel[providerReview.action]} — Products</Text><Text>{all.length} active POS products</Text>
          <Text color="textMuted">Review every product. Existing destination mappings retain their Memgine identity. New products can be created or manually linked to an existing Memgine product, including products without an active Store mapping. The server rechecks the POS catalog, prices, terminal assignment and database impact before applying everything in one transaction.</Text>
          {pending.length?<View><Text color="danger">Resolve pending work before applying.</Text>{pending.map(([key,n])=><Text key={key}>{pendingLabel[key]??key}: {n}</Text>)}</View>:null}
          <Text variant="bodyStrong">{counts.create} create · {counts.link} link · {counts.keep} keep/restore · {all.length-selectedCount} not reviewed</Text>
          <Button label="Keep all existing destination mappings" variant="outline" disabled={reviewBusy} onPress={()=>setBulk(all,"KEEP")}/>
          <Button label="Select all unmapped as new" variant="outline" disabled={reviewBusy} onPress={()=>setBulk(all,"CREATE")}/>
          <Button label="Select filtered unmapped as new" variant="outline" disabled={reviewBusy} onPress={()=>setBulk(filtered,"CREATE")}/>
          <Button label="Clear decisions" variant="outline" disabled={reviewBusy||!selectedCount} onPress={()=>{setDecisions({});setApproved(false);setLinking("");}}/>
          <Input value={search} onChangeText={v=>{setSearch(v);setPage(0);}} placeholder="Search name, SKU, Short Code or category"/>
          <Checkbox value={unreviewed} label="Show only unreviewed products" onValueChange={v=>{setUnreviewed(v);setPage(0);}}/>
          {filtered.slice(actualPage*PAGE,(actualPage+1)*PAGE).map(p=>{const key=keyOf(p),existing=mappings.get(key)??[],current=decisions[key],m=existing[0];return <View key={key} style={panelStyle}>
            <Text variant="bodyStrong">{p.productName}</Text><Text color="textMuted">SKU: {p.externalSku??"—"} · Short Code: {p.shortCode??"—"} · {price(p.unitPriceMinor,p.currencyCode)}</Text>
            {existing.length?<><Text>Existing Memgine product: {m.productName??m.productId??"Unavailable"}</Text>{m.snapshots.map(s=><Text key={s.snapshotId} color="textMuted">Previous price: {price(s.priceMinor,s.currency)} → current {price(p.unitPriceMinor,p.currencyCode)}</Text>)}<Button label={current?.decision==="KEEP"?"Selected: keep/restore":"Keep existing Memgine product"} disabled={reviewBusy||existing.length!==1||!canKeep(m)} variant={current?.decision==="KEEP"?"primary":"outline"} onPress={()=>choose(p,"KEEP")}/>{existing.length!==1||!canKeep(m)?<Text color="danger">Existing mapping or product requires reconciliation before this catalog can be applied.</Text>:null}</>:<>
              <View style={{flexDirection:"row",flexWrap:"wrap",gap:theme.spacing.xs}}><Button label={current?.decision==="CREATE"?"Selected: create":"Create new"} variant={current?.decision==="CREATE"?"primary":"outline"} disabled={reviewBusy} onPress={()=>choose(p,"CREATE")}/><Button label={current?.decision==="LINK"?`Linked: ${products.find(x=>x.productId===current.productId)?.productName??"Memgine product"}`:"Link existing"} variant={current?.decision==="LINK"?"primary":"outline"} disabled={reviewBusy} onPress={()=>{setLinking(linking===key?"":key);setLinkSearch("");}}/></View>
              {linking===key?<View style={{gap:theme.spacing.xs}}><Text color="textMuted">Manual migration search includes active Memgine products without operational mappings. Nothing is linked automatically.</Text><Input value={linkSearch} onChangeText={setLinkSearch} placeholder="Search Memgine name, SKU or Short Code"/>{linkCandidates(p).map(({target,evidence})=><Button key={target.productId} label={`${target.productName} · ${target.catalogName??"Memgine"} · ${target.sku??"No SKU"} · Short Code ${target.shortCode??"—"}${evidence.sameShortCode?" · Short Code match":""}`} variant="outline" disabled={reviewBusy} onPress={()=>choose(p,"LINK",target)}/>)}{!linkCandidates(p).length?<Text color="textMuted">No matching products. Search manually or choose Create new.</Text>:null}</View>:null}
            </>}
            {current?<Button label="Clear this decision" size="sm" variant="outline" disabled={reviewBusy} onPress={()=>{setDecisions(old=>{const next={...old};delete next[key];return next;});setApproved(false);}}/>:null}
          </View>;})}
          <View style={{flexDirection:"row",alignItems:"center",gap:theme.spacing.sm,flexWrap:"wrap"}}><Button label="Previous" variant="outline" disabled={actualPage===0||busy} onPress={()=>setPage(actualPage-1)}/><Text>{filtered.length?actualPage*PAGE+1:0}–{Math.min((actualPage+1)*PAGE,filtered.length)} of {filtered.length}</Text><Button label="Next" variant="outline" disabled={(actualPage+1)*PAGE>=filtered.length||busy} onPress={()=>setPage(actualPage+1)}/></View>
          {unavailable.length?<View style={{gap:theme.spacing.xs}}><Text color="danger" variant="bodyStrong">{unavailable.length} existing products with membership benefit or offer links are not covered by the current choices.</Text>{unavailable.slice(0,20).map(p=><Text key={p.productId}>{p.productName} · {p.benefitCount} benefits · {p.offerCount} offers</Text>)}{unavailable.length>20?<Text>And {unavailable.length-20} more.</Text>:null}<Text color="textMuted">Their records are preserved, but availability at this Store may be lost. Link equivalent POS items to these existing products when appropriate.</Text></View>:null}
          <Checkbox value={approved} label="I reviewed every decision and understand any uncovered membership products may be unavailable at this Store." onValueChange={setApproved}/>
          <Button label={`Confirm ${actionLabel[providerReview.action]}`} disabled={reviewBusy||pending.length>0||!approved||selectedCount!==all.length||!all.length} onPress={()=>void applyProvider()}/>
          <Button label="Cancel" variant="outline" disabled={busy} onPress={clearReview}/>
        </View>:null}
        {history!==null?<View style={panelStyle}><Text variant="bodyStrong">Catalog history</Text>{!history.length?<Text color="textMuted">No history recorded.</Text>:history.map(item=><View key={item.actionId} style={{gap:theme.spacing.xs,borderBottomWidth:1,borderColor:theme.colors.border,paddingBottom:theme.spacing.sm}}><Text variant="bodyStrong">{actionLabel[item.action]??item.action}</Text><Text color="textMuted">{new Date(item.recordedAt).toLocaleString()} · {item.storeId?storeName(item.storeId):"All associated Stores"}</Text><Text>{item.outcome?.retiredMappings?.length??0} retired · {item.outcome?.approvedMappings?.length??0} approved{item.outcome?.syncResult?` · ${item.outcome.syncResult.mappedCount} synchronized`:""}</Text></View>)}{historyMore?<Button label="Load older history" variant="outline" disabled={busy} onPress={()=>void readHistory(true)}/>:null}<Button label="Back" variant="outline" disabled={busy} onPress={clearReview}/></View>:null}
      </View>
    </Modal>
  </View>;
}
