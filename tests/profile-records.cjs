"use strict";
// Disposable native-test profiles only. Never point this helper at a user's profile.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const files=[['main','catalog.sqlite3'],['projects','projects.sqlite3'],['sessions','sessions.sqlite3'],['verifications','verifications.sqlite3']];
function open(directory){
  const {DatabaseSync}=require('node:sqlite');
  const db=new DatabaseSync(path.join(directory,'workspace-store',files[0][1]));
  for(const [schema,file] of files.slice(1))db.prepare(`ATTACH DATABASE ? AS ${schema}`).run(path.join(directory,'workspace-store',file));
  return db;
}
function read(directory){
  if(!fs.existsSync(path.join(directory,'workspace-store',files[0][1])))return JSON.parse(fs.readFileSync(path.join(directory,'workspace.json'),'utf8'));
  const db=open(directory);
  try{
    db.exec('BEGIN');
    if(!db.prepare('SELECT revision FROM main.metadata WHERE version=1').get())throw Error('Uncommitted generated profile');
    const root={},pending=[];
    for(const [schema] of files)for(const row of db.prepare(`SELECT * FROM ${schema}.records ORDER BY category,ordinal,id`).all()){
      const value=JSON.parse(row.data);
      if(row.category==='root')root[row.id]=value;
      else if(row.category==='array')root[row.id]=[];
      else if(row.category==='object')root[row.id]={};
      else pending.push([row.category,row.id,value]);
    }
    for(const [kind,id,value] of pending)if(kind==='verifications')root[kind][id]=value;else root[kind].push(value);
    db.exec('COMMIT');return root;
  }finally{db.close();}
}
function write(directory,value){
  if(!fs.existsSync(path.join(directory,'workspace-store',files[0][1])))return fs.writeFileSync(path.join(directory,'workspace.json'),JSON.stringify(value));
  const db=open(directory);
  try{
    db.exec('BEGIN IMMEDIATE');for(const [schema] of files)db.exec(`DELETE FROM ${schema}.records`);
    const insert=(schema,category,id,ordinal,item)=>{
      const data=JSON.stringify(item),digest=crypto.createHash('sha256').update(data).digest();
      db.prepare(`INSERT INTO ${schema}.records(category,id,ordinal,data,digest,project_id,folder_id,archived) VALUES(?,?,?,?,?,?,?,?)`).run(category,id,ordinal,data,digest,item?.projectId??null,item?.folderId??null,item?.archived===true?1:0);
    };
    for(const [name,field] of Object.entries(value)){
      if(['projects','sessions','links','jobs'].includes(name)){
        insert('main','array',name,0,null);const schema=['projects','sessions'].includes(name)?name:'main';
        field.forEach((item,i)=>insert(schema,name,item.id??'#'+i,i,item));
      }else if(name==='verifications'&&field&&typeof field==='object'){
        insert('main','object',name,0,null);for(const [id,item] of Object.entries(field))insert('verifications',name,id,0,item);
      }else insert('main','root',name,0,field);
    }
    db.exec('UPDATE main.metadata SET revision=revision+1 WHERE version=1;COMMIT');
  }catch(error){db.exec('ROLLBACK');throw error;}finally{db.close();}
}
module.exports={read,write,open};
