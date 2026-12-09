use super::*;

fn generated() -> Value {
    json!({"id":id(),"name":"Generated database","engine":"postgresql",
        "permissions":{"schema":true,"read":true,"sql":false},"projectIds":[id()],
        "credentialId":id(),"revision":id()})
}

#[test]
fn mixed_catalog_retains_unknown_values_and_never_publishes_opaque_credentials() {
    let valid = generated();
    let mut extra = generated();
    let marker = id();
    extra["future"] = json!({"private": marker});
    extra["name"] = json!(format!("Bearer {marker}"));
    let mut permission = generated();
    permission["permissions"]["read"] = json!("true");
    let mut sequence = generated();
    sequence["permissions"] = json!([true, false, false]);
    let rows = json!([valid, extra, permission, sequence, null, [marker], marker]);
    let raw = serde_json::to_vec(&rows).unwrap();
    let c = Catalog::new(&rows, None);
    let status = c.status(&id());
    assert_eq!(status["items"].as_array().unwrap().len(), 1);
    assert_eq!(status["invalidItems"].as_array().unwrap().len(), 6);
    assert!(c.decoded[0].is_ok());
    assert!(c.decoded[1..].iter().all(|v| v.is_err()));
    assert!(c.credential(1).is_none());
    assert!(c.credential(2).is_some());
    assert_eq!(status["invalidItems"][0]["name"], "");
    for raw in [
        marker.as_str(),
        valid["credentialId"].as_str().unwrap(),
        extra["id"].as_str().unwrap(),
        extra["revision"].as_str().unwrap(),
        permission["credentialId"].as_str().unwrap(),
    ] {
        assert!(!status.to_string().contains(raw));
    }
    assert_eq!(serde_json::to_vec(&rows).unwrap(), raw);
}

#[test]
fn identical_rows_have_distinct_stale_checked_locators() {
    let raw = json!([null, null, generated()]);
    let c = Catalog::new(&raw, None);
    let gen = id();
    let status = c.status(&gen);
    let a = &status["invalidItems"][0];
    let b = &status["invalidItems"][1];
    assert_ne!(a["recoveryKey"], b["recoveryKey"]);
    assert_eq!(c.locate(&gen, a).unwrap(), 0);
    assert_eq!(c.locate(&gen, b).unwrap(), 1);
    assert!(c.locate(&id(), b).is_err());
    assert!(c
        .locate(&gen, &json!({"recoveryKey":c.key(&gen,2)}))
        .is_err());
}

#[test]
fn missing_null_and_malformed_roots_do_not_imply_a_trusted_row() {
    let null = Value::Null;
    assert!(Catalog::new(&null, None).rows.is_empty());
    for raw in [generated(), json!(id()), json!(false)] {
        let c = Catalog::new(&raw, None);
        assert!(c.malformed_root);
        assert_eq!(c.status(&id())["invalidItems"][0]["reason"], "catalog");
        assert!(c.credential(0).is_none());
        assert_eq!(c.public_hint(0), ("", ""));
    }
}

#[test]
fn resolving_a_collision_does_not_activate_or_reveal_the_untouched_survivor() {
    for field in IDENTITIES {
        for damaged in [false, true] {
            let a = generated();
            let mut b = generated();
            b[field] = a[field].clone();
            if damaged {
                b["permissions"] = json!([]);
            }
            let unrelated = generated();
            let rows = json!([a, b, unrelated]);
            let c = Catalog::new(&rows, None);
            assert!(c.decoded[0].is_err() && c.decoded[1].is_err() && c.decoded[2].is_ok());
            assert!(c.credential(0).is_none() && c.credential(1).is_none());
            let next = json!([b, unrelated]);
            let holds = json!(c.remaining_holds(Some(0), &next));
            assert_eq!(holds.as_array().unwrap().len(), 1);
            let reopened = Catalog::new(&next, Some(&holds));
            assert!(reopened.decoded[0].is_err() && reopened.credential(0).is_none());
            assert!(reopened.decoded[1].is_ok());
            let remaining = json!([unrelated]);
            assert!(reopened.remaining_holds(Some(0), &remaining).is_empty());
        }
    }
}

#[test]
fn noncanonical_aliases_and_damaged_holds_cannot_grant_vault_access() {
    let raw = generated();
    let mut other = generated();
    other["credentialId"] = json!(uuid::Uuid::parse_str(raw["credentialId"].as_str().unwrap())
        .unwrap()
        .simple()
        .to_string());
    let rows = json!([raw, other]);
    assert!(Catalog::new(&rows, None).decoded.iter().all(|r| r.is_err()));
    let one = json!([raw]);
    for holds in [Value::Null, json!({}), json!(true), json!([id()])] {
        let c = Catalog::new(&one, Some(&holds));
        assert!(c.decoded[0].is_err() && c.credential(0).is_none());
    }
}

#[test]
fn explicit_editor_ownership_checks_distinguish_valid_legacy_and_bound_records() {
    let a = id();
    let b = id();
    let value = Secret {
        connection_string: id(),
        owner: Some([a.clone(), b.clone()]),
    };
    assert!(value.belongs_to(&a, &b, false));
    assert!(!value.belongs_to(&a, &id(), true));
    assert!(!value.belongs_to(&id(), &b, false));
    let legacy: Secret = serde_json::from_value(json!({"connectionString":id()})).unwrap();
    assert!(!legacy.belongs_to(&a, &b, false));
    assert!(legacy.belongs_to(&a, &b, true));
}

#[test]
fn deleting_a_project_only_removes_its_grant_from_valid_rows() {
    let valid = generated();
    let project = valid["projectIds"][0].clone();
    let mut bad = generated();
    bad["projectIds"] = json!([project]);
    bad["future"] = json!([id()]);
    let mut db = json!({KEY:[valid,bad,null,0]});
    forget_project(&mut db, &project);
    assert!(db[KEY][0]["projectIds"].as_array().unwrap().is_empty());
    assert_eq!(db[KEY][1], bad);
    assert_eq!(db[KEY][2], Value::Null);
    assert_eq!(db[KEY][3], 0);
}

#[test]
fn foreign_slot_mentions_never_leak_as_public_fields_or_get_deleted() {
    let a = generated();
    for make_b in 0..4 {
        let mut b = generated();
        let slot = &a["credentialId"];
        match make_b {
            0 => b["id"] = slot.clone(),
            1 => b["name"] = slot.clone(),
            2 => b["projectIds"] = json!([slot]),
            _ => b["future"] = json!({"opaque":[slot]}),
        }
        let rows = json!([a, b]);
        let c = Catalog::new(&rows, None);
        assert!(c.credential(0).is_none());
        assert!(c.decoded.iter().all(|r| r.is_err()));
        assert!(!c.status(&id()).to_string().contains(slot.as_str().unwrap()));
    }
}

#[test]
fn malformed_vault_envelopes_cannot_claim_legacy_or_bound_ownership() {
    let value = id();
    for blob in [
        json!([value]),
        json!([value, [id(), id()]]),
        json!({"connectionString":value,"owner":null}),
        json!({"connectionString":value,"owner":[id(),"invalid"]}),
        json!({"connectionString":value,"unknown":true}),
    ] {
        assert!(decode_secret(&blob.to_string()).is_none());
    }
    assert!(decode_secret(&json!({"connectionString":value}).to_string()).is_some());
    assert!(
        decode_secret(&json!({"connectionString":value,"owner":[id(),id()]}).to_string()).is_some()
    );
}

#[test]
fn new_and_repaired_rows_cannot_disable_peers_before_a_vault_write() {
    let peer = generated();
    let db = json!({"projects":[{"id":peer["id"]}]});
    let c_rows = json!([peer, null]);
    let before = Catalog::new(&c_rows, None);
    for alias in [
        &peer["id"],
        &peer["credentialId"],
        &peer["revision"],
        &peer["projectIds"][0],
    ] {
        let mut input = generated();
        input["name"] = alias.clone();
        input["projectIds"] = json!([]);
        assert!(draft(&db, &input).is_err());
    }
    for field in ["id", "revision", "credentialId"] {
        let mut fresh = generated();
        fresh["projectIds"] = json!([peer[field]]);
        for changed in [1, 2] {
            let mut candidate = before.rows.to_vec();
            if changed == 1 {
                candidate[changed] = fresh.clone();
            } else {
                candidate.push(fresh.clone());
            }
            assert!(before.check_save(&candidate, changed).is_err());
            assert!(before.decoded[0].is_ok());
        }
    }
    let mut normal = generated();
    normal["projectIds"] = peer["projectIds"].clone();
    assert!(before.check_save(&[peer.clone(), normal], 1).is_ok());
    assert_eq!(c_rows, json!([peer, null]));
}

#[test]
fn project_grant_removal_cannot_reactivate_an_untouched_collision_peer() {
    let mut healthy = generated();
    let mut survivor = generated();
    let project = survivor["id"].clone();
    healthy["projectIds"] = json!([project, id()]);
    survivor["permissions"]["sql"] = json!(true);
    let extra = generated();
    let mut db = json!({KEY:[healthy,survivor,extra,null]});
    let before = Catalog::new(&db[KEY], None);
    assert!(before.decoded[0].is_ok() && before.decoded[1].is_err());
    forget_project(&mut db, &project);
    assert_eq!(db[KEY][0]["projectIds"], json!([healthy["projectIds"][1]]));
    assert_eq!(db[KEY][1], survivor);
    assert_eq!(db[KEY][2], extra);
    assert_eq!(db[KEY][3], Value::Null);
    let reopen: Value = serde_json::from_slice(&serde_json::to_vec(&db).unwrap()).unwrap();
    let after = Catalog::new(&reopen[KEY], reopen.get(HOLDS));
    assert!(after.decoded[0].is_ok() && after.decoded[2].is_ok());
    assert!(after.decoded[1].is_err() && after.credential(1).is_none());
    let saved = db.clone();
    forget_project(&mut db, &project);
    assert_eq!(db, saved);
}
