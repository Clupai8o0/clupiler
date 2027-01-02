use super::*;
use crate::runpod::{
    cost_card,
    tests::{card_inputs, test_service},
    Store,
};
use std::fs;

const PNG: &[u8] = b"\x89PNG\r\n\x1a\nsampleIEND\xaeB`\x82";

fn request(value: Value) -> Request {
    serde_json::from_value(value).unwrap()
}

#[test]
fn only_picture_settings_can_enter_the_fixed_graph() {
    let input = request(json!({"prompt":"a snowy peak"}));
    input.check().unwrap();
    let graph = z_image(&input);
    assert_eq!(
        graph["7"]["inputs"],
        json!({"width":1024,"height":1024,"batch_size":1})
    );
    assert!(graph["8"]["inputs"]["seed"].as_u64().unwrap() <= MAX_SEED);
    assert_eq!(graph["5"]["inputs"]["text"], "a snowy peak");
    assert_eq!(graph["8"]["inputs"]["negative"], json!(["6", 0]));
    assert_eq!(graph["8"]["inputs"]["steps"], 8);
    assert_eq!(graph["8"]["inputs"]["sampler_name"], "res_multistep");
    assert_eq!(graph["10"]["class_type"], "SaveImage");
    assert!(serde_json::from_value::<Request>(json!({"prompt":"a", "graph":{}})).is_err());
    for bad in [
        json!({"prompt":""}),
        json!({"prompt":" "}),
        json!({"prompt":"é".repeat(4001)}),
        json!({"prompt":"a","width":240}),
        json!({"prompt":"a","height":2064}),
        json!({"prompt":"a","width":257}),
        json!({"prompt":"a","height":1025}),
        json!({"prompt":"a","seed":MAX_SEED+1}),
        json!({"prompt":"a","count":0}),
        json!({"prompt":"a","count":9}),
    ] {
        assert!(request(bad).check().is_err());
    }
    for seed in [0, MAX_SEED] {
        let input = request(
            json!({"prompt":"é".repeat(4000),"seed":seed,"count":8,"width":256,"height":2048}),
        );
        input.check().unwrap();
        let graph = z_image(&input);
        assert_eq!(graph["8"]["inputs"]["seed"], seed);
        assert_eq!(
            graph["7"]["inputs"],
            json!({"width":256,"height":2048,"batch_size":8})
        );
    }
}

#[test]
fn destinations_are_checked_and_png_names_are_clean_and_never_reused() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    assert!(Target::new(Path::new("."), "pictures", "a").is_err());
    assert!(Target::new(&root.join("missing"), "pictures", "a").is_err());
    for bad in [
        "..",
        "sub/../file",
        "/tmp",
        ".git",
        "a/.GiT/hooks",
        "C:\\evil",
        "..\\foo",
    ] {
        assert!(Target::new(&root, bad, "a").is_err(), "{bad}");
    }
    assert!(fs::read_dir(&root).unwrap().next().is_none());
    let target = Target::new(&root, "a/b", "b/ir d!").unwrap();
    let folder = root.join("a/b");
    let first = folder.join("bird-1.png");
    fs::write(&first, b"old").unwrap();
    assert!(Target::new(&first, "pictures", "x").is_err());
    assert!(target.save(b"not a png").is_err());
    assert!(target.save(&PNG[..PNG.len() - 1]).is_err());
    assert_eq!(target.save(PNG).unwrap(), folder.join("bird-2.png"));
    assert_eq!(fs::read(&first).unwrap(), b"old");
    assert_eq!(fs::read_dir(folder).unwrap().count(), 2);
    let target = Target::new(&root, ".", &"x".repeat(120)).unwrap();
    assert_eq!(
        target.save(PNG).unwrap(),
        root.join(format!("{}-1.png", "x".repeat(60)))
    );
}

#[cfg(unix)]
#[test]
fn links_cannot_create_folders_or_save_pictures_outside_the_chat_or_in_git() {
    use std::os::unix::fs::symlink;
    let dir = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::create_dir(root.join(".git")).unwrap();
    symlink(root.join(".git"), root.join("hidden")).unwrap();
    symlink(outside.path(), root.join("away")).unwrap();
    for bad in ["away", "away/nested", "hidden/hooks"] {
        assert!(Target::new(root, bad, "a").is_err());
    }
    let target = Target::new(root, "pictures", "a").unwrap();
    fs::remove_dir(root.join("pictures")).unwrap();
    symlink(outside.path(), root.join("pictures")).unwrap();
    assert!(target.save(PNG).is_err());
    assert!(fs::read_dir(outside.path()).unwrap().next().is_none());
    assert!(!root.join(".git/hooks").exists());

    let here = root.join("real");
    fs::create_dir(&here).unwrap();
    let open = output::Directory::open(&here.canonicalize().unwrap()).unwrap();
    assert!(open.still_at(&here));
    fs::rename(&here, root.join("moved")).unwrap();
    fs::create_dir(&here).unwrap();
    assert!(!open.still_at(&here));
}

fn pending(root: &Path, id: &str) -> Arc<Job> {
    Arc::new(Job {
        run: "one".into(),
        id: id.into(),
        target: Target::new(root, "pictures", "sample").unwrap(),
        count: 1,
        progress: Mutex::new(Progress {
            prompt: "p".into(),
            answer: Answer::queued(id.into()),
        }),
    })
}

#[test]
fn the_oldest_finished_job_makes_room_and_active_jobs_are_never_lost() {
    let dir = tempfile::tempdir().unwrap();
    let jobs = Jobs::default();
    let make = |n: usize| pending(dir.path(), &n.to_string());
    for i in 0..MAX_JOBS {
        jobs.reserve(&make(i)).unwrap();
    }
    assert!(jobs.reserve(&make(100)).is_err());
    guard(&guard(&jobs.jobs)[1].progress).answer.state = State::Done;
    guard(&guard(&jobs.jobs)[2].progress).answer.state = State::Failed;
    jobs.reserve(&make(100)).unwrap();
    let entries = guard(&jobs.jobs);
    assert_eq!(entries.len(), MAX_JOBS);
    assert_eq!(entries[0].id, "0");
    assert_eq!(entries[1].id, "2");
}

#[cfg(unix)]
mod http {
    use super::*;
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::{TcpListener, TcpStream};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::thread;

    #[derive(Default)]
    struct Fake {
        hits: Vec<String>,
        posted: Value,
        queue: Value,
        history: Value,
        reject: bool,
        oversized: bool,
        lost: bool,
        trouble: u8,
        cut: bool,
    }

    impl Fake {
        fn reply(&mut self, mut stream: TcpStream) {
            let mut reader = BufReader::new(&stream);
            let mut head = String::new();
            while !head.ends_with("\r\n\r\n") {
                if reader.read_line(&mut head).unwrap() == 0 {
                    return; // Link checks the socket before using it.
                }
            }
            let length = head
                .lines()
                .find_map(|line| {
                    line.to_ascii_lowercase()
                        .strip_prefix("content-length: ")?
                        .parse()
                        .ok()
                })
                .unwrap_or(0);
            let mut body = vec![0; length];
            reader.read_exact(&mut body).unwrap();
            assert!(!head.to_lowercase().contains("authorization:"));
            let path = head.split_whitespace().nth(1).unwrap();
            self.hits.push(path.into());
            let mut status = "200 OK";
            let value = match path {
                "/system_stats" => json!({}),
                "/queue" if self.trouble > 0 => {
                    self.trouble -= 1;
                    status = "500 Internal Server Error";
                    json!({})
                }
                "/queue" => self.queue.clone(),
                "/history?max_items=1" => self.history.clone(),
                "/prompt" => {
                    assert!(head.starts_with("POST "));
                    self.posted = serde_json::from_slice(&body).unwrap();
                    if self.lost {
                        if self.cut {
                            let _ =
                                stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 90\r\n\r\n{");
                        }
                        return;
                    }
                    if self.reject {
                        status = "400 Bad Request";
                        json!({"error":{"message":"invalid prompt"},
                            "node_errors":{"2":{"errors":[{"message":"Missing encoder","details":"é".repeat(500)}]}}})
                    } else {
                        json!({"prompt_id": self.posted["prompt_id"]})
                    }
                }
                _ if path.starts_with("/history/") => {
                    // "p" stands for the one that was asked for.
                    let id = path.trim_start_matches("/history/");
                    let mut history = self.history.clone();
                    if self.posted["prompt_id"] == id && !history["p"].is_null() {
                        history[id] = history["p"].take();
                    }
                    history
                }
                _ if path.starts_with("/view?") => {
                    assert!(path.contains("filename=bird.png") && path.contains("type=output"));
                    let size = if self.oversized {
                        64 * 1024 * 1024 + 1
                    } else {
                        PNG.len()
                    };
                    write!(
                        stream,
                        "HTTP/1.1 200 OK\r\nContent-Length: {size}\r\nConnection: close\r\n\r\n"
                    )
                    .unwrap();
                    let _ = stream.write_all(PNG);
                    return;
                }
                _ => panic!("unexpected request: {path}"),
            };
            let text = value.to_string();
            write!(stream, "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{text}", text.len()).unwrap();
        }
    }

    fn with_server(test: impl FnOnce(&Service, &Mutex<Fake>, &Path)) {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let service = test_service(&root);
        let (_, _, catalog) = card_inputs();
        let setup = first_setup();
        let facts = model(&setup).unwrap().facts();
        let quote = cost_card(&Store::default(), setup, 0, facts, &catalog).unwrap();
        let mut run = Run::new("one".into(), quote, unix_now() - 120);
        run.set_phase(Phase::Ready, unix_now() - 100);
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        service
            .shared
            .change(|s| {
                run.local_port = Some(port);
                s.runs.push(run);
                Ok(())
            })
            .unwrap();
        assert!(service.pictures.port("one").is_err());
        // Stand in for ssh with its forced cat command and a listening local port.
        let link = Arc::new(
            Link::open_with(port, Kind::Image, |inner| {
                assert_eq!(inner, port);
                std::process::Command::new("cat")
            })
            .unwrap(),
        );
        service.pictures.connect("one", &link);
        assert_eq!(
            service.snapshot().runs[0]
                .local_url
                .as_ref()
                .unwrap()
                .as_str(),
            format!("http://127.0.0.1:{port}")
        );
        let fake = Mutex::new(Fake {
            queue: json!({"queue_running":[],"queue_pending":[]}),
            history: json!({"p":{"outputs":{"10":{"images":[{"filename":"bird.png","type":"output","subfolder":""}]}}}}),
            ..Fake::default()
        });
        let stop = AtomicBool::new(false);
        listener.set_nonblocking(true).unwrap();
        thread::scope(|scope| {
            scope.spawn(|| {
                while !stop.load(Ordering::Relaxed) {
                    if let Ok((socket, _)) = listener.accept() {
                        socket.set_nonblocking(false).unwrap();
                        socket
                            .set_read_timeout(Some(Duration::from_secs(2)))
                            .unwrap();
                        guard(&fake).reply(socket);
                    } else {
                        thread::sleep(Duration::from_millis(2));
                    }
                }
            });
            struct Stop<'a>(&'a AtomicBool);
            impl Drop for Stop<'_> {
                fn drop(&mut self) {
                    self.0.store(true, Ordering::Relaxed);
                }
            }
            let _stop = Stop(&stop);
            test(&service, &fake, &root);
        });
        drop(link);
        assert!(service.pictures.port("one").is_err());
    }

    #[test]
    fn a_prompt_marks_use_saves_at_the_requested_root_and_returns_the_cached_answer() {
        with_server(|service, fake, root| {
            service
                .shared
                .change(|s| {
                    let mut text = s.runs[0].clone();
                    text.id = "text".into();
                    text.quote.setup.kind = Kind::Text;
                    text.last_active = 1;
                    s.runs.insert(0, text);
                    Ok(())
                })
                .unwrap();
            let jobs = &service.pictures;
            let before = unix_now();
            let input = request(json!({"prompt":"a bird","name":"jay","seed":123}));
            let answer = jobs.submit(service, "one", input, root).unwrap();
            assert_eq!(answer.state, State::Done, "{answer:?}");
            assert!(service.shared.get().runs[1].last_active >= before);
            assert_eq!(service.shared.get().runs[0].last_active, 1);
            assert_eq!(answer.files, [root.join("pictures/jay-1.png")]);
            assert_eq!(fs::read(&answer.files[0]).unwrap(), PNG);
            let again = jobs.result(service, "one", &answer.job).unwrap();
            assert_eq!(again.files, answer.files);
            assert!(jobs.result(service, "text", &answer.job).is_err());
            assert!(jobs.result(service, "other", &answer.job).is_err());
            assert!(jobs
                .result(service, "one", "unknown")
                .unwrap()
                .why
                .unwrap()
                .contains("again"));
            let log = guard(fake);
            assert_eq!(log.hits.len(), 3);
            assert_eq!(log.posted["prompt"]["8"]["inputs"]["seed"], 123);
            assert!(!log.posted.to_string().contains("jay"));
        });
    }

    #[test]
    fn a_picture_job_can_only_be_used_on_the_ready_picture_run() {
        with_server(|service, fake, root| {
            for (kind, phase) in [
                (Kind::Text, Phase::Ready),
                (Kind::Image, Phase::Loading),
                (Kind::Image, Phase::Stopping),
            ] {
                service
                    .shared
                    .change(|s| {
                        let run = &mut s.runs[0];
                        run.set_phase(phase, unix_now());
                        run.quote.setup.kind = kind;
                        Ok(())
                    })
                    .unwrap();
                let input = request(json!({"prompt":"a bird"}));
                assert!(service
                    .pictures
                    .submit(service, "one", input, root)
                    .is_err());
                assert!(service.pictures.result(service, "one", "job").is_err());
            }
            assert!(guard(fake).hits.is_empty());
        });
    }

    #[test]
    fn queue_history_and_health_are_read_from_comfyui() {
        with_server(|service, fake, _| {
            let jobs = &service.pictures;
            assert!(jobs.healthy("one"));
            guard(fake).queue =
                json!({"queue_running":[[1,"r"]],"queue_pending":[[2,"q"],[3,"p"]]});
            let reading = jobs.metrics("one").unwrap();
            assert_eq!((reading.running, reading.waiting), (1., 2.));
            assert_eq!(reading.newest.as_deref(), Some("p"));
            guard(fake).history = json!({});
            let client = Client::new(jobs, "one", Instant::now() + WAIT);
            let mut answer = Answer::queued("id".into());
            assert!(client.poll("p", &mut answer).unwrap().is_none());
            assert_eq!((answer.state, answer.ahead), (State::Queued, 2));
            assert!(client.poll("r", &mut answer).unwrap().is_none());
            assert_eq!((answer.state, answer.ahead), (State::Running, 0));
            for image in [
                json!({"filename":"../bird.png"}),
                json!({"filename":"bird.png", "subfolder":"../input"}),
                json!({"filename":"bird.png", "type":"input"}),
            ] {
                assert!(client.view(&image).is_err());
            }
            assert!(!guard(fake)
                .hits
                .iter()
                .any(|path| path.starts_with("/view")));
        });
    }

    #[test]
    fn a_later_result_resumes_the_same_batch_after_the_wait_or_a_lost_tunnel() {
        with_server(|service, fake, root| {
            let jobs = &service.pictures;
            let mut job = pending(root, "handle");
            Arc::get_mut(&mut job).unwrap().count = 2;
            jobs.reserve(&job).unwrap();
            guard(fake).history = json!({});
            guard(fake).queue = json!({"queue_running":[[1,"r"]],"queue_pending":[[2,"p"]]});
            let first = jobs.wait(&job, Instant::now() + Duration::from_millis(300));
            assert_eq!((first.state, first.ahead), (State::Queued, 1));
            let link = guard(&jobs.links).remove("one").unwrap();
            let again = jobs.result(service, "one", &first.job).unwrap();
            assert_eq!(again.state, State::Queued);
            assert!(again.why.unwrap().contains("reconnect"));
            guard(&jobs.links).insert("one".into(), link);
            guard(fake).history = json!({"p":{"outputs":{"10":{"images":[
                {"filename":"bird.png"},{"filename":"bird.png","subfolder":"batch 2"}]}}}});
            let done = jobs.result(service, "one", &first.job).unwrap();
            assert_eq!(done.state, State::Done);
            assert_eq!(
                done.files,
                [
                    root.join("pictures/sample-1.png"),
                    root.join("pictures/sample-2.png")
                ]
            );
            assert!(done.why.is_none());
        });
    }

    #[test]
    fn a_lost_reply_still_finds_the_picture_and_is_asked_for_once() {
        for cut in [false, true] {
            with_server(|service, fake, root| {
                guard(fake).lost = true;
                guard(fake).cut = cut;
                let input = request(json!({"prompt":"a bird"}));
                let answer = service
                    .pictures
                    .submit(service, "one", input, root)
                    .unwrap();
                assert_eq!(answer.state, State::Done, "{answer:?}");
                let hits = &guard(fake).hits;
                assert_eq!(hits.iter().filter(|p| *p == "/prompt").count(), 1);
            });
        }
    }

    #[test]
    fn trouble_inside_comfyui_does_not_lose_the_picture() {
        with_server(|service, fake, root| {
            let jobs = &service.pictures;
            let pictures = std::mem::take(&mut guard(fake).history);
            guard(fake).history = json!({});
            guard(fake).trouble = 1;
            let input = request(json!({"prompt":"a bird"}));
            let answer = jobs.submit(service, "one", input, root).unwrap();
            assert_eq!(answer.state, State::Queued);
            assert!(answer.why.unwrap().contains("500"));
            guard(fake).history = pictures;
            let answer = jobs.result(service, "one", &answer.job).unwrap();
            assert_eq!(answer.state, State::Done, "{answer:?}");
        });
    }

    #[test]
    fn a_picture_removed_on_the_comfyui_page_stops_waiting() {
        with_server(|service, fake, root| {
            guard(fake).history = json!({});
            let jobs = &service.pictures;
            let input = request(json!({"prompt":"a bird"}));
            let answer = jobs.submit(service, "one", input, root).unwrap();
            assert_eq!(answer.state, State::Failed);
            assert!(answer.why.unwrap().contains("no longer"));
        });
    }

    #[test]
    fn concurrent_results_publish_exactly_one_file() {
        with_server(|service, fake, root| {
            let jobs = &service.pictures;
            jobs.reserve(&pending(root, "handle")).unwrap();
            let get = || jobs.result(service, "one", "handle").unwrap();
            thread::scope(|scope| {
                let other = scope.spawn(get);
                let answer = get();
                assert_eq!(answer.state, State::Done, "{answer:?}");
                assert_eq!(answer.files, other.join().unwrap().files);
            });
            assert_eq!(fs::read_dir(root.join("pictures")).unwrap().count(), 1);
            assert_eq!(
                guard(fake)
                    .hits
                    .iter()
                    .filter(|p| p.starts_with("/view?"))
                    .count(),
                1
            );
        });
    }

    #[test]
    fn node_errors_are_short_and_large_or_failed_pictures_are_not_saved() {
        with_server(|service, fake, root| {
            let send = || {
                service
                    .pictures
                    .submit(service, "one", request(json!({"prompt":"bird"})), root)
                    .unwrap()
            };
            guard(fake).reject = true;
            let answer = send();
            assert_eq!(answer.state, State::Failed);
            let reason = answer.why.unwrap();
            assert!(reason.starts_with("Missing encoder"));
            assert_eq!(reason.chars().count(), 300);
            guard(fake).reject = false;
            guard(fake).oversized = true;
            assert!(send().why.unwrap().contains("too large"));
            guard(fake).history = json!({"p":{"status":{"status_str":"error","messages":[
                ["execution_error",{"exception_message":"Out of memory"}]]}}});
            assert_eq!(send().why.as_deref(), Some("Out of memory"));
            assert!(fs::read_dir(root.join("pictures"))
                .unwrap()
                .next()
                .is_none());
        });
    }
}
