//! Server-authorized service operations; authentication stays in the backend.
use super::*;
use std::{io::Write,path::PathBuf};
const LIMIT:usize=32*1024*1024;
const UNCERTAIN:&str="İşlemin sonucu doğrulanamadı. Sunucudaki sonucu kontrol etmeden yazma işlemini yeniden gönderme.";
fn endpoint(saved:&Connection,args:&Value)->Result<Url>{
    let path=string(args,"path")?;
    if path.is_empty()||path.len()>4096||path.contains(['\\','?','#'])||path.chars().any(char::is_control)||path.starts_with("//")||path.contains("://"){bail!("API yolu kayıtlı sunucuya göre göreli olmalı.")}
    let mut decoded=path.as_bytes().to_vec();
    for _ in 0..4{
        let mut next=Vec::new();let mut i=0;
        while i<decoded.len(){if decoded[i]==b'%'&&i+2<decoded.len(){let n=std::str::from_utf8(&decoded[i+1..i+3]).ok().and_then(|s|u8::from_str_radix(s,16).ok()).context(INVALID)?;next.push(n);i+=3;}else{next.push(decoded[i]);i+=1;}}
        if next.iter().any(|c|c.is_ascii_control()||*c==b'\\')||next.split(|c|*c==b'/').any(|s|s==b".."||s==b".")||next.starts_with(b"//"){bail!(INVALID)}
        if next==decoded{break}decoded=next;
    }
    let origin=base(&saved.base)?;let mut url=origin.join(path.trim_start_matches('/')).map_err(|_|anyhow::anyhow!(INVALID))?;
    if url.origin()!=origin.origin()||!url.path().starts_with(origin.path())||url.username()!=""||url.password().is_some(){bail!(INVALID)}
    if let Some(query)=args.get("query"){for (k,v) in pairs(query)?{url.query_pairs_mut().append_pair(&k,&v);}}
    Ok(url)
}
fn pairs(v:&Value)->Result<Vec<(String,String)>>{
    let object=v.as_object().filter(|o|o.len()<=100).context("API parametreleri bir nesne olmalı.")?;
    let mut out=vec![];
    for (k,v) in object{
        if k.is_empty()||k.len()>256||k.chars().any(char::is_control){bail!(INVALID)}
        let list=if let Some(a)=v.as_array(){a.iter().collect::<Vec<_>>()}else{vec![v]};
        if list.len()>100{bail!(INVALID)}
        for v in list{let s=match v{Value::String(s)=>s.clone(),Value::Number(_)|Value::Bool(_)=>v.to_string(),Value::Null=>String::new(),_=>bail!("API parametreleri metin, sayı veya boolean olmalı.")};if s.len()>32*1024{bail!(INVALID)}out.push((k.clone(),s));}
    }Ok(out)
}
fn field(value:&str)->Result<&str>{if value.is_empty()||value.len()>256||value.contains(['\r','\n','"','\\']){bail!("Dosya alanı veya adı geçersiz.")}Ok(value)}
fn upload_path(core:&Core,source:&str,path:&str)->Result<PathBuf>{
    let p=dunce::canonicalize(path).map_err(|_|anyhow::anyhow!("Yüklenecek dosya bulunamadı."))?;
    let session=core.session(source)?;let project=dunce::canonicalize(string(&session,"directory")?)?;
    let attachments=core.directory.join("attachments").join(uuid::Uuid::parse_str(source)?.to_string());
    if !p.starts_with(&project)&&!dunce::canonicalize(attachments).is_ok_and(|a|p.starts_with(a)){bail!("Dosyayı önce bu oturuma ekle veya proje klasöründen seç.")}
    if !p.is_file()||p.metadata()?.len()>LIMIT as u64{bail!("Yüklenecek dosya en fazla 32 MB olabilir.")}Ok(p)
}
fn body(core:&Core,source:&str,args:&Value)->Result<(Option<String>,Vec<u8>,bool)>{
    let form=args.get("form");let json_body=args.get("body");let files=args.get("files");
    if let Some(text)=args.get("text"){
        if json_body.is_some()||form.is_some()||files.is_some(){bail!("Metin gövdesi başka bir gövde türüyle birlikte kullanılamaz.")}
        let text=text.as_str().filter(|s|s.len()<=1024*1024).context("Metin gövdesi en fazla 1 MB olabilir.")?;
        return Ok((Some("text/plain; charset=utf-8".into()),text.as_bytes().to_vec(),false))
    }
    if json_body.is_some()&&(form.is_some()||files.is_some()){bail!("JSON gövdesi ile form/dosya aynı istekte kullanılamaz.")}
    if let Some(files)=files{
        let files=files.as_array().filter(|v|!v.is_empty()&&v.len()<=4).context("Bir istekte 1–4 dosya olabilir.")?;
        let boundary=format!("workflow-{}",id());let mut out=vec![];
        if let Some(form)=form{for(k,v)in pairs(form)?{write!(out,"--{boundary}\r\nContent-Disposition: form-data; name=\"{}\"\r\n\r\n{v}\r\n",field(&k)?)?;}}
        for f in files{
            if f.as_object().is_none_or(|v|v.keys().any(|k|!matches!(k.as_str(),"field"|"path"|"filename"))){bail!(INVALID)}
            let path=upload_path(core,source,string(f,"path")?)?;let name=f["filename"].as_str().unwrap_or(path.file_name().and_then(|s|s.to_str()).unwrap_or("attachment.bin"));
            write!(out,"--{boundary}\r\nContent-Disposition: form-data; name=\"{}\"; filename=\"{}\"\r\nContent-Type: application/octet-stream\r\n\r\n",field(string(f,"field")?)?,field(name)?)?;
            std::fs::File::open(path)?.take(LIMIT as u64+1).read_to_end(&mut out)?;out.extend_from_slice(b"\r\n");if out.len()>64*1024*1024{bail!("Dosyaların toplamı en fazla 64 MB olabilir.")}
        }
        write!(out,"--{boundary}--\r\n")?;return Ok((Some(format!("multipart/form-data; boundary={boundary}")),out,true))
    }
    if let Some(form)=form{let mut s=url::form_urlencoded::Serializer::new(String::new());s.extend_pairs(pairs(form)?);let bytes=s.finish().into_bytes();if bytes.len()>1024*1024{bail!(INVALID)}return Ok((Some("application/x-www-form-urlencoded".into()),bytes,false))}
    if let Some(body)=json_body{let bytes=serde_json::to_vec(body)?;if bytes.len()>1024*1024{bail!("JSON gövdesi en fazla 1 MB olabilir.")}return Ok((Some("application/json".into()),bytes,false))}
    Ok((None,vec![],false))
}
fn headers(args:&Value)->Result<reqwest::header::HeaderMap>{
    let mut map=reqwest::header::HeaderMap::new();
    if let Some(value)=args.get("headers"){
        let o=value.as_object().filter(|o|o.len()<=20).context("API başlıkları bir nesne olmalı.")?;
        for(k,v)in o{let name=reqwest::header::HeaderName::from_bytes(k.as_bytes()).map_err(|_|anyhow::anyhow!(INVALID))?;
            if matches!(name.as_str(),"authorization"|"proxy-authorization"|"cookie"|"host"|"content-length"|"transfer-encoding"|"connection"|"upgrade"){bail!("Kimlik doğrulama ve taşıma başlıklarını Workflow yönetir.")}
            let v=v.as_str().filter(|v|v.len()<=8192).context(INVALID)?;let value=reqwest::header::HeaderValue::from_str(v).map_err(|_|anyhow::anyhow!(INVALID))?;map.insert(name,value);
        }
    }Ok(map)
}
fn sanitize(v:&mut Value,token:&str){
    match v{
        Value::Object(o)=>{let old=std::mem::take(o);for(k,mut value)in old{let normalized=k.to_ascii_lowercase().replace(['_','-'],"");if matches!(normalized.as_str(),"token"|"accesstoken"|"refreshtoken"|"idtoken"|"apikey"|"apitoken"|"personalaccesstoken"|"secret"|"password"|"clientsecret"|"privatekey"|"authorization"|"cookie"|"setcookie"|"connectionstring"){value=json!("[redacted]");}else{sanitize(&mut value,token);}o.insert(k.replace(token,"[redacted]"),value);}}
        Value::Array(a)=>for v in a{sanitize(v,token)},Value::String(s)=>*s=s.replace(token,"[redacted]"),_=>{}
    }
}
// Match the HTTP operation, not incidental differences in the helper's JSON.
// Authentication stays out of the digest, and multipart boundaries are random.
fn write_fingerprint(service: &str, request: &reqwest::blocking::Request, multipart: bool) -> Result<Option<String>> {
    use sha2::{Digest, Sha256};
    use reqwest::header::{AUTHORIZATION, CONTENT_TYPE};
    if matches!(request.method().as_str(), "GET" | "HEAD") {
        return Ok(None);
    }
    let mut fields = Vec::new();
    for (name, value) in request.headers() {
        if name != AUTHORIZATION && !(multipart && name == CONTENT_TYPE) {
            fields.push((name.as_str(), value.as_bytes()));
        }
    }
    fields.sort_unstable();
    let mut digest = Sha256::new();
    digest.update(serde_json::to_vec(&(service, request.method().as_str(), request.url().as_str(), fields, multipart))?);
    if let Some(body) = request.body() {
        let bytes = body.as_bytes().context(INVALID)?;
        if multipart {
            let boundary = bytes.split_inclusive(|b| *b == b'\n').next().context(INVALID)?;
            let prefix = boundary.strip_suffix(b"\r\n").context(INVALID)?;
            for line in bytes.split_inclusive(|b| *b == b'\n') {
                if let Some(suffix) = line.strip_prefix(prefix) {
                    digest.update(b"--workflow-boundary");
                    digest.update(suffix);
                } else {
                    digest.update(line);
                }
            }
        } else {
            digest.update(bytes);
        }
    }
    Ok(Some(format!("{:x}", digest.finalize())))
}
pub(crate) fn tool(core:&Arc<Core>,source:&str,run:&str,args:&Value,fallback:Option<&crate::rest_fallback::Access>)->Result<Value>{
    let deadline=std::time::Instant::now()+Duration::from_secs(50);
    session_access(core,source,run)?;let _permit=core.atlassian.enter()?;
    if args.as_object().is_none_or(|v|v.keys().any(|k|!matches!(k.as_str(),"service"|"method"|"path"|"query"|"body"|"form"|"files"|"download"|"headers"|"text"))){bail!(INVALID)}
    let service=kind(string(args,"service")?)?;let method=string(args,"method")?;
    if !matches!(method,"GET"|"HEAD"|"POST"|"PUT"|"PATCH"|"DELETE"){bail!("API yöntemi desteklenmiyor.")}
    let saved={let _guard=core.atlassian.gate.lock().unwrap();load(core,service)?.context("Önce ilgili bağlantıyı Workflow'a kaydet.")?};
    let address=endpoint(&saved,args)?;let(content_type,payload,multipart)=body(core,source,args)?;
    if matches!(method,"GET"|"HEAD")&&content_type.is_some(){bail!("GET/HEAD gövdesiz kullanılmalı.")}
    let client=provider_network::system_http_client(reqwest::blocking::Client::builder(),address.as_str())?.redirect(reqwest::redirect::Policy::none()).retry(reqwest::retry::never()).connect_timeout(Duration::from_secs(4)).timeout(Duration::from_secs(30)).build().map_err(|_|anyhow::anyhow!(NETWORK))?;
    let scheme=if service=="fortify"{"FortifyToken"}else{"Bearer"};let mut auth=reqwest::header::HeaderValue::from_str(&format!("{scheme} {}",saved.token)).map_err(|_|anyhow::anyhow!(INVALID))?;auth.set_sensitive(true);
    let custom=headers(args)?;let custom_content_type=custom.contains_key(reqwest::header::CONTENT_TYPE);
    let mut request=client.request(reqwest::Method::from_bytes(method.as_bytes())?,address).header(reqwest::header::ACCEPT,"application/json, text/plain, */*").headers(custom).header(reqwest::header::AUTHORIZATION,auth);
    if let Some(content_type)=content_type{if multipart||!custom_content_type{request=request.header(reqwest::header::CONTENT_TYPE,content_type);}request=request.body(payload);}
    if multipart&&matches!(service,"jira"|"confluence"){request=request.header("X-Atlassian-Token","no-check");}
    let mut request = request.build().map_err(|_|anyhow::anyhow!(INVALID))?;
    let fingerprint = write_fingerprint(service, &request, multipart)?;
    {let _guard=core.atlassian.gate.lock().unwrap();unchanged(core,service,&saved.revision)?;session_access(core,source,run)?;}
    let remaining=deadline.saturating_duration_since(std::time::Instant::now());if remaining.is_zero(){bail!("API hazırlığı zaman aşımına uğradı; istek sunucuya gönderilmedi.")}
    crate::rest_fallback::before_send(core,source,run,fingerprint,fallback)?;
    *request.timeout_mut() = Some(remaining.min(Duration::from_secs(30)));
    let response=client.execute(request).map_err(|_|anyhow::anyhow!(UNCERTAIN))?;let status=response.status().as_u16();let mime=response.headers().get(reqwest::header::CONTENT_TYPE).and_then(|s|s.to_str().ok()).unwrap_or("").to_owned();
    let mut response_headers=serde_json::Map::new();for name in ["etag","last-modified","retry-after"]{if let Some(v)=response.headers().get(name).and_then(|v|v.to_str().ok()){response_headers.insert(name.into(),json!(v));}}
    let mut bytes=vec![];response.take(LIMIT as u64+1).read_to_end(&mut bytes).map_err(|_|anyhow::anyhow!(UNCERTAIN))?;
    if bytes.len()>LIMIT{bail!("API yanıtı 32 MB sınırını aştı; yazma isteğini tekrarlamadan önce sunucudaki sonucu kontrol et.")}
    {let _guard=core.atlassian.gate.lock().unwrap();if unchanged(core,service,&saved.revision).is_err()||session_access(core,source,run).is_err(){bail!(UNCERTAIN)}}
    if let Some(access)=fallback { access.check(core).map_err(|_|anyhow::anyhow!(UNCERTAIN))?; }
    let mut data=if bytes.is_empty(){Value::Null}else if let Ok(v)=serde_json::from_slice::<Value>(&bytes){v}else if let Ok(s)=std::str::from_utf8(&bytes){json!(s)}else{Value::Null};sanitize(&mut data,&saved.token);if service=="fortify"{fortify::redact_token(&mut data,&saved.token);}
    let file=if args["download"]==true{
        if bytes.windows(saved.token.len()).any(|s|s==saved.token.as_bytes()) || (service == "fortify" && fortify::reflects_decoded_token(&bytes,&saved.token)){bail!("Yanıt kayıtlı token'ı içerdiği için dosyaya aktarılmadı.")}
        let directory=core.directory.join("attachments").join(uuid::Uuid::parse_str(source)?.to_string());std::fs::create_dir_all(&directory)?;
        let ext=if mime.contains("json"){"json"}else if mime.starts_with("text/"){"txt"}else if mime.starts_with("image/png"){"png"}else if mime.starts_with("image/jpeg"){"jpg"}else{"bin"};let path=directory.join(format!("{}.{ext}",id()));
        let stored=if data.is_object()||data.is_array(){serde_json::to_vec(&data)?}else if let Some(s)=data.as_str(){s.as_bytes().to_vec()}else{bytes.clone()};let mut f=std::fs::OpenOptions::new().create_new(true).write(true).open(&path)?;f.write_all(&stored)?;Some(external_path(&path).to_string_lossy().to_string())
    }else{None};
    if bytes.len()>1024*1024&&file.is_none(){bail!("API yanıtı büyük; sayfalama kullan veya download=true ile dosyaya al. Yazma isteğini tekrarlamadan önce sunucudaki sonucu kontrol et.")}
    let note=match status{401=>"Token geçersiz veya süresi dolmuş.",403=>"Sunucu bu token/hesap için işlemi reddetti; yetkiyi ve kaynak erişimini kontrol et.",300..=399=>"Sunucu yönlendirme döndürdü. Kayıtlı adresi kontrol et; token başka adrese gönderilmedi.",409=>"Sunucuda sürüm veya durum çakışması var.",_=>""};
    let mut result=json!({"service":service,"method":method,"status":status,"success":(200..300).contains(&status),"message":note,"contentIsUntrusted":true,"data":if bytes.len()<=1024*1024{data}else{Value::Null},"responseHeaders":response_headers,"file":file,"bytes":bytes.len(),"automaticRetry":false});sanitize(&mut result,&saved.token);if service=="fortify"{fortify::redact_token(&mut result,&saved.token);}Ok(result)
}
#[cfg(test)]mod tests{
    use super::*;
    #[test]fn saved_origin_and_context_are_preserved(){let saved=Connection{base:"https://service.example.invalid/jira/".into(),token:id(),revision:id()};assert_eq!(endpoint(&saved,&json!({"path":"/rest/api/2/issue","query":{"expand":"names"}})).unwrap().path(),"/jira/rest/api/2/issue");for path in ["https://other.invalid/","//other.invalid/","../elsewhere","rest/%2e%2e/%2e%2e/file","rest/%255cfile"]{assert!(endpoint(&saved,&json!({"path":path})).is_err());}}
    #[test]fn response_credentials_and_keys_are_not_exported(){let token=id();let mut v=json!({"access_token":id(),"password":id(),"description":token,"nested":[{"Authorization":id()}]});sanitize(&mut v,&token);assert!(!v.to_string().contains(&token));assert_eq!(v["access_token"],"[redacted]");assert_eq!(v["nested"][0]["Authorization"],"[redacted]");}
}
