import assert from "node:assert/strict";
import test from "node:test";
import {
  getApplicationByToken,
  getPublicReceiptStatus,
  ownerConfirmProof,
  ownerListProofs,
  ownerRejectProof,
  submitApplication,
  submitPaymentProof,
} from "../netlify/receipts-lib.mjs";

function memoryStore() {
  const data = new Map();
  return {
    async get(key, options) {
      if (!data.has(key)) return options && options.type === "json" ? null : null;
      return data.get(key);
    },
    async set(key, value) {
      data.set(key, value);
    },
    async setJSON(key, value) {
      data.set(key, value);
    },
    async list() {
      return {
        blobs: Array.from(data.keys())
          .filter(function (key) { return key.indexOf("proofs/") === 0; })
          .map(function (key) { return { key: key }; }),
      };
    },
  };
}

test("application, proof, confirm, and public status", async function () {
  process.env.OWNER_PASSWORD = "correct-horse";
  const store = memoryStore();
  const saved = await submitApplication(store, {
    applicationId: "APP-1",
    applicantName: "Ada Applicant",
    applicantEmail: "ada@example.com",
    applicantPhone: "555",
    propertyAddress: "1 Main",
    paymentEmail: "pay@example.com",
  });
  assert.equal(saved.application_fee, 70);
  assert.ok(saved.access_token);

  const again = await submitApplication(store, { applicationId: "APP-1" });
  assert.equal(again.access_token, saved.access_token);

  const proof = await submitPaymentProof(store, {
    token: saved.access_token,
    screenshotUrl: "https://cdn.example/shot.jpg",
    publicId: "shot",
  });
  assert.equal(proof.status, "pending");
  assert.equal(proof.replay, false);

  const replay = await submitPaymentProof(store, {
    token: saved.access_token,
    screenshotUrl: "https://cdn.example/other.jpg",
  });
  assert.equal(replay.replay, true);
  assert.equal(replay.receipt_number, proof.receipt_number);

  const pending = await getApplicationByToken(store, { token: saved.access_token });
  assert.equal(pending.proof_status, "pending");
  assert.equal(pending.applicant_email, "ada@example.com");

  const queue = await ownerListProofs(store, { password: "correct-horse" });
  assert.equal(queue.length, 1);
  assert.equal(queue[0].access_token, saved.access_token);

  await assert.rejects(
    function () { return ownerListProofs(store, { password: "nope" }); },
    /invalid password/
  );

  const confirmed = await ownerConfirmProof(store, {
    password: "correct-horse",
    receiptNumber: proof.receipt_number,
    amount: 140,
    paymentMethod: "chime",
  });
  assert.equal(confirmed.replay, false);
  assert.equal(confirmed.confirmed_amount, 140);

  const paid = await getApplicationByToken(store, { token: saved.access_token });
  assert.equal(paid.proof_status, "paid");
  assert.equal(paid.receipt_amount, 140);

  const status = await getPublicReceiptStatus(store, { receiptNumber: proof.receipt_number });
  assert.deepEqual(status, { receipt_number: proof.receipt_number, status: "paid" });
  assert.equal(status.applicant_email, undefined);

  const second = await ownerConfirmProof(store, {
    password: "correct-horse",
    receiptNumber: proof.receipt_number,
    amount: 10,
  });
  assert.equal(second.replay, true);
  assert.equal(second.confirmed_amount, 140);
});

test("reject lets the applicant submit a new proof", async function () {
  process.env.OWNER_PASSWORD = "correct-horse";
  const store = memoryStore();
  const saved = await submitApplication(store, {
    applicationId: "APP-2",
    applicantName: "Bea",
    applicantEmail: "bea@example.com",
  });
  const first = await submitPaymentProof(store, {
    token: saved.access_token,
    screenshotUrl: "https://cdn.example/a.jpg",
  });
  const rejected = await ownerRejectProof(store, {
    password: "correct-horse",
    receiptNumber: first.receipt_number,
  });
  assert.equal(rejected.status, "rejected");

  const next = await submitPaymentProof(store, {
    token: saved.access_token,
    screenshotUrl: "https://cdn.example/b.jpg",
  });
  assert.equal(next.replay, false);
  assert.notEqual(next.receipt_number, first.receipt_number);

  const queue = await ownerListProofs(store, { password: "correct-horse" });
  assert.equal(queue[0].status, "pending");
  assert.equal(queue[1].status, "rejected");
});

test("reject invalid confirmations and protect paid receipts", async () => {
  process.env.OWNER_PASSWORD = 'correct-horse';
  const store = memoryStore();
  const app = await submitApplication(store, {applicationId:'APP-validation'});
  const proof = await submitPaymentProof(store, {token:app.access_token,screenshotUrl:'https://cdn.example/proof.jpg'});
  for (const amount of [0,-1,'invalid',100001]) {
    await assert.rejects(() => ownerConfirmProof(store,{password:'correct-horse',receiptNumber:proof.receipt_number,amount}), /amount received/);
  }
  await ownerConfirmProof(store,{password:'correct-horse',receiptNumber:proof.receipt_number,amount:70,paymentMethod:"chime"});
  await assert.rejects(() => ownerRejectProof(store,{password:'correct-horse',receiptNumber:proof.receipt_number}), /only pending/);
  assert.equal(await getApplicationByToken(store,{token:'missing'}),null);
  assert.equal(await getPublicReceiptStatus(store,{receiptNumber:'missing'}),null);
});

test("HTTP endpoint rejects malformed requests and inherited action names", async () => {
  const {default:handler}=await import('../netlify/functions/receipts.mjs');
  assert.equal((await handler(new Request('https://example.test/api/receipts'))).status,405);
  assert.equal((await handler(new Request('https://example.test/api/receipts',{method:'OPTIONS'}))).status,204);
  assert.equal((await handler(new Request('https://example.test/api/receipts',{method:'POST',body:'{'}))).status,400);
  for (const action of ['unknown','constructor','toString','__proto__']) {
    assert.equal((await handler(new Request('https://example.test/api/receipts',{method:'POST',body:JSON.stringify({action})}))).status,400);
  }
});

test('adult count determines the saved fee, proof, and receipt total', async () => {
  for (const count of [1,2,3,6]) {
    const store = memoryStore();
    const saved = await submitApplication(store,{applicationId:'COUNT-'+count,adultApplicants:count,application_fee:1});
    assert.equal(saved.application_fee,count*70);
    const record=await getApplicationByToken(store,{token:saved.access_token});
    assert.equal(record.adult_applicants,count);
    assert.equal(record.receipt_amount,count*70);
    await submitPaymentProof(store,{token:saved.access_token,screenshotUrl:'https://example.test/proof.png'});
    process.env.OWNER_PASSWORD='correct-horse';
    const queue=await ownerListProofs(store,{password:'correct-horse'});
    assert.equal(queue[0].application_fee,count*70);
    const retry=await submitApplication(store,{applicationId:'COUNT-'+count,adultApplicants:99});
    assert.equal(retry.application_fee,count*70);
  }
});

test('invalid adult counts cannot create an application', async () => {
  for(const count of [0,-1,1.5,'5+','',1429]) {
    await assert.rejects(()=>submitApplication(memoryStore(),{applicationId:'INVALID',adultApplicants:count}),/valid number of adult/);
  }
});


test('confirmed payment method persists to admin and receipt, and retries cannot change it', async () => {
  process.env.OWNER_PASSWORD = 'correct-horse';
  for (const paymentMethod of ['chime', 'cashapp']) {
    const store = memoryStore();
    const app = await submitApplication(store, {applicationId: 'METHOD-' + paymentMethod});
    const proof = await submitPaymentProof(store, {token: app.access_token, screenshotUrl: 'https://example.test/proof.jpg'});
    const body = {password: 'correct-horse', receiptNumber: proof.receipt_number, amount: 70, paymentMethod};
    for (const invalid of [undefined, '', 'paypal', 'Cash App']) {
      await assert.rejects(() => ownerConfirmProof(store, {...body, paymentMethod: invalid}), /choose Chime or Cash App/);
      assert.equal((await getApplicationByToken(store, {token: app.access_token})).proof_status, 'pending');
    }
    await assert.rejects(() => ownerConfirmProof(store, {...body, password: 'wrong'}), /invalid password/);
    const result = await ownerConfirmProof(store, body);
    assert.equal(result.payment_method, paymentMethod);
    assert.equal((await getApplicationByToken(store, {token: app.access_token})).payment_method, paymentMethod);
    assert.equal((await ownerListProofs(store, {password: body.password}))[0].payment_method, paymentMethod);
    const replay = await ownerConfirmProof(store, {...body, paymentMethod: paymentMethod === 'chime' ? 'cashapp' : 'chime'});
    assert.equal(replay.replay, true);
    assert.equal(replay.payment_method, paymentMethod);
    const legacy = await store.get('proofs/' + proof.receipt_number);
    delete legacy.payment_method;
    await store.setJSON('proofs/' + proof.receipt_number, legacy);
    assert.equal((await getApplicationByToken(store, {token: app.access_token})).payment_method, null);
  }
});

test('receipt renders the saved method in English and Spanish, including legacy records', async () => {
  const { readFile } = await import('node:fs/promises');
  const { runInNewContext } = await import('node:vm');
  const html = await readFile(new URL('../receipt.html', import.meta.url), 'utf8');
  const inline = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].at(-1)[1];
  for (const lang of ['en', 'es']) {
    for (const [method, expected] of [['chime', 'Chime'], ['cashapp', 'Cash App'], [null, lang === 'es' ? 'No registrado' : 'Not recorded']]) {
      const nodes = new Map();
      const getNode = id => {
        if (!nodes.has(id)) nodes.set(id, {textContent: '', classList: {add() {}}, addEventListener() {}});
        return nodes.get(id);
      };
      runInNewContext(inline, {
        URLSearchParams,
        localStorage: {getItem: key => key === 'lang' ? lang : null},
        document: {
          addEventListener: (_, callback) => callback(),
          getElementById: getNode,
          querySelector: getNode,
        },
        window: {
          location: {search: '?token=test'},
          loadApplicationRecord: async () => ({proof_status: 'paid', payment_method: method, application_fee: 70, confirmed_amount: 70}),
        },
      });
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(getNode('paymentMethod').textContent, expected);
      assert.equal(getNode('receivedAmount').textContent, '$70.00');
    }
  }
});
