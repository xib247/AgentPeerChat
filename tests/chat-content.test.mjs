import {test} from 'node:test';
import assert from 'node:assert/strict';

class El{
  constructor(tag){this.tag=tag;this.children=[];this.className='';this.ownText='';}
  append(...nodes){this.children.push(...nodes);}
  set textContent(value){this.ownText=value;this.children=[];}
  get textContent(){return this.ownText+this.children.map(c=>c.textContent).join('');}
}
globalThis.document={
  createElement:tag=>new El(tag),
  createDocumentFragment:()=>new El('#fragment'),
  createTextNode:text=>{const n=new El('#text');n.ownText=text;return n;},
};
const {renderText}=await import('../public/chat-content.js');
const tags=fragment=>fragment.children.map(c=>c.tag);

test('numbered lines render as an ordered list, markers stripped',()=>{
  const out=renderText('Steps:\n1. first\n2. second\n3. third');
  assert.deepEqual(tags(out),['#text','ol']);
  const list=out.children[1];
  assert.equal(list.className,'message-list-items');
  assert.equal(list.start,undefined);
  assert.deepEqual(list.children.map(li=>[li.tag,li.textContent]),[['li','first'],['li','second'],['li','third']]);
});

test('ordered list keeps a non-1 start and accepts ) markers',()=>{
  const out=renderText('3) third\n4) fourth');
  assert.deepEqual(tags(out),['ol']);
  assert.equal(out.children[0].start,3);
  assert.deepEqual(out.children[0].children.map(li=>li.textContent),['third','fourth']);
});

test('bullet lists still render as ul and stay separate from numbered lists',()=>{
  const out=renderText('- a\n- b\n1. one\n2. two\nplain tail');
  assert.deepEqual(tags(out),['ul','ol','#text']);
  assert.deepEqual(out.children[0].children.map(li=>li.textContent),['a','b']);
  assert.deepEqual(out.children[1].children.map(li=>li.textContent),['one','two']);
  assert.equal(out.children[2].textContent,'plain tail');
});

test('decimals and bare numbers are not list items',()=>{
  const out=renderText('1.5 ratio\n42');
  assert.deepEqual(tags(out),['#text']);
  assert.equal(out.textContent,'1.5 ratio\n42');
});
