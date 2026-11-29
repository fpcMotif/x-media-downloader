---- MODULE Relay ----
EXTENDS Naturals, FiniteSets

CONSTANTS Jobs, NoJob, Work, Lease, MaxElapsed, MaxRetries, Horizon,
          SelfReschedule, HeadOnly, BudgetFromClaim, CheckLease, Deadline, HeadRecheck,
          AllowCrash, AllowError, AllowDisconnect

VARIABLES now, status, accepted, nextAt, left, failures, epochOf, claimed, firstClaim,
          cFence, cActive, cLease, cEpoch, connected, discos,
          sched, running, starvedFail, fifoBroken

jobVars == <<status, accepted, nextAt, left, failures, epochOf, claimed, firstClaim>>
ctlVars == <<cFence, cActive, cLease, cEpoch, connected, discos>>
flags == <<starvedFail, fifoBroken>>
vars == <<now, jobVars, ctlVars, sched, running, flags>>

Live == {"queued", "uploading"}
Terminal == {"completed", "failed"}
Max(a, b) == IF a > b THEN a ELSE b

Worker(j, t) == [k |-> "worker", j |-> j, at |-> t]
Wake(j, t) == [k |-> "wake", j |-> j, at |-> t]

Budget(j) == IF BudgetFromClaim /\ claimed[j] THEN firstClaim[j]
             ELSE IF BudgetFromClaim THEN now
             ELSE accepted[j]
Expired(j) == now - Budget(j) >= MaxElapsed

QueuedIn(st) == {k \in Jobs : st[k] = "queued"}
IsHead(j) == \A k \in QueuedIn(status) : nextAt[j] <= nextAt[k]
Heads(st, na) ==
  LET q == QueuedIn(st) IN
  IF q = {} THEN {NoJob} ELSE {k \in q : \A m \in q : na[k] <= na[m]}

Auth(r) ==
  /\ connected
  /\ cEpoch = epochOf[r.j]
  /\ cActive = r.j
  /\ cFence = r.f
  /\ cLease > now
  /\ status[r.j] = "uploading"

Init ==
  /\ now = 0
  /\ status = [j \in Jobs |-> "new"]
  /\ accepted = [j \in Jobs |-> 0]
  /\ nextAt = [j \in Jobs |-> 0]
  /\ left = [j \in Jobs |-> Work]
  /\ failures = [j \in Jobs |-> 0]
  /\ epochOf = [j \in Jobs |-> 0]
  /\ claimed = [j \in Jobs |-> FALSE]
  /\ firstClaim = [j \in Jobs |-> 0]
  /\ cFence = 0 /\ cActive = NoJob /\ cLease = 0 /\ cEpoch = 0
  /\ connected = TRUE /\ discos = 0
  /\ sched = {} /\ running = {}
  /\ starvedFail = FALSE /\ fifoBroken = FALSE

Submit(j) ==
  /\ status[j] = "new" /\ connected
  /\ status' = [status EXCEPT ![j] = "queued"]
  /\ accepted' = [accepted EXCEPT ![j] = now]
  /\ nextAt' = [nextAt EXCEPT ![j] = now]
  /\ epochOf' = [epochOf EXCEPT ![j] = cEpoch]
  /\ sched' = sched \cup {Worker(j, now)}
  /\ UNCHANGED <<now, left, failures, claimed, firstClaim, ctlVars, running, flags>>

ClaimNow(s) ==
  LET j == s.j IN
  /\ cFence' = cFence + 1
  /\ cActive' = j
  /\ cLease' = now + Lease
  /\ fifoBroken' = (fifoBroken \/ (status[j] = "queued" /\ ~IsHead(j)))
  /\ status' = [status EXCEPT ![j] = "uploading"]
  /\ claimed' = [claimed EXCEPT ![j] = TRUE]
  /\ firstClaim' = IF claimed[j] THEN firstClaim ELSE [firstClaim EXCEPT ![j] = now]
  /\ sched' = (sched \ {s}) \cup {Wake(j, now + Lease)}
  /\ running' = running \cup {[j |-> j, f |-> cFence + 1, t |-> now]}
  /\ UNCHANGED <<now, accepted, nextAt, left, failures, epochOf, cEpoch, connected, discos, starvedFail>>

FireWorker(s) ==
  /\ s \in sched /\ s.k = "worker" /\ s.at <= now
  /\ LET j == s.j
         due == IF CheckLease THEN Max(cLease, nextAt[j]) ELSE nextAt[j]
         deferHead == HeadOnly /\ status[j] = "queued" /\ ~IsHead(j)
     IN
     \/ /\ status[j] \notin Live
        /\ sched' = sched \ {s}
        /\ UNCHANGED <<now, jobVars, ctlVars, running, flags>>
     \/ /\ status[j] \in Live
        /\ (~connected \/ epochOf[j] /= cEpoch \/ Expired(j))
        /\ status' = [status EXCEPT ![j] = "failed"]
        /\ starvedFail' = (starvedFail \/ (connected /\ epochOf[j] = cEpoch /\ ~claimed[j]))
        /\ sched' = sched \ {s}
        /\ UNCHANGED <<now, accepted, nextAt, left, failures, epochOf, claimed, firstClaim,
                       ctlVars, running, fifoBroken>>
     \/ /\ status[j] \in Live
        /\ connected /\ epochOf[j] = cEpoch /\ ~Expired(j)
        /\ due > now
        /\ sched' = (sched \ {s}) \cup {Wake(j, due)}
        /\ UNCHANGED <<now, jobVars, ctlVars, running, flags>>
     \/ /\ status[j] \in Live
        /\ connected /\ epochOf[j] = cEpoch /\ ~Expired(j)
        /\ due <= now /\ deferHead
        /\ \E h \in Heads(status, nextAt) :
             sched' = (sched \ {s}) \cup {Worker(h, now), Wake(j, now + HeadRecheck)}
        /\ UNCHANGED <<now, jobVars, ctlVars, running, flags>>
     \/ /\ status[j] \in Live
        /\ connected /\ epochOf[j] = cEpoch /\ ~Expired(j)
        /\ due <= now /\ ~deferHead
        /\ ClaimNow(s)

FireWake(s) ==
  /\ s \in sched /\ s.k = "wake" /\ s.at <= now
  /\ sched' = (sched \ {s}) \cup (IF status[s.j] \in Live THEN {Worker(s.j, now)} ELSE {})
  /\ UNCHANGED <<now, jobVars, ctlVars, running, flags>>

Release(r, st2, na2) ==
  /\ cActive' = NoJob
  /\ cLease' = 0
  /\ \E n \in Heads(st2, na2) :
       sched' = sched
                \cup (IF SelfReschedule /\ st2[r.j] = "queued"
                      THEN {Worker(r.j, Max(na2[r.j], now))} ELSE {})
                \cup (IF n /= NoJob /\ (n /= r.j \/ ~SelfReschedule)
                      THEN {Worker(n, Max(na2[n], now))} ELSE {})

Slice(r) ==
  /\ r \in running /\ now >= r.t + 1
  /\ running' = running \ {r}
  /\ IF ~Auth(r)
     THEN UNCHANGED <<now, jobVars, ctlVars, sched, flags>>
     ELSE LET j == r.j IN
       \/ LET l2 == left[j] - 1
              st2 == [status EXCEPT ![j] = IF l2 = 0 THEN "completed" ELSE "queued"]
              na2 == [nextAt EXCEPT ![j] = now]
          IN /\ left' = [left EXCEPT ![j] = l2]
             /\ status' = st2
             /\ nextAt' = na2
             /\ Release(r, st2, na2)
             /\ UNCHANGED <<now, accepted, failures, epochOf, claimed, firstClaim,
                            cFence, cEpoch, connected, discos, flags>>
       \/ /\ AllowError
          /\ LET f2 == failures[j] + 1
                 st2 == [status EXCEPT ![j] = IF f2 >= MaxRetries THEN "failed" ELSE "queued"]
                 na2 == [nextAt EXCEPT ![j] = now + f2]
             IN /\ failures' = [failures EXCEPT ![j] = f2]
                /\ status' = st2
                /\ nextAt' = na2
                /\ Release(r, st2, na2)
                /\ UNCHANGED <<now, accepted, left, epochOf, claimed, firstClaim,
                               cFence, cEpoch, connected, discos, flags>>

Crash(r) ==
  /\ AllowCrash /\ r \in running
  /\ running' = running \ {r}
  /\ UNCHANGED <<now, jobVars, ctlVars, sched, flags>>

Disconnect ==
  /\ AllowDisconnect /\ connected /\ discos = 0
  /\ connected' = FALSE /\ cEpoch' = cEpoch + 1 /\ discos' = 1
  /\ sched' = sched \cup {Worker(k, now) : k \in QueuedIn(status)}
  /\ UNCHANGED <<now, jobVars, cFence, cActive, cLease, running, flags>>

Reconnect ==
  /\ ~connected
  /\ connected' = TRUE
  /\ sched' = sched \cup {Worker(k, now) : k \in QueuedIn(status)}
  /\ UNCHANGED <<now, jobVars, cFence, cActive, cLease, cEpoch, discos, running, flags>>

Retry(j) ==
  /\ status[j] = "failed" /\ connected /\ epochOf[j] = cEpoch
  /\ ~Expired(j) /\ failures[j] < MaxRetries
  /\ status' = [status EXCEPT ![j] = "queued"]
  /\ nextAt' = [nextAt EXCEPT ![j] = now]
  /\ sched' = sched \cup {Worker(j, now)}
  /\ UNCHANGED <<now, accepted, left, failures, epochOf, claimed, firstClaim, ctlVars, running, flags>>

Tick ==
  /\ now < Horizon
  /\ ~\E s \in sched : s.at <= now
  /\ ~\E r \in running : now >= r.t + Deadline
  /\ now' = now + 1
  /\ UNCHANGED <<jobVars, ctlVars, sched, running, flags>>

Next ==
  \/ \E j \in Jobs : Submit(j) \/ Retry(j)
  \/ \E s \in sched : FireWorker(s) \/ FireWake(s)
  \/ \E r \in running : Slice(r) \/ Crash(r)
  \/ Disconnect \/ Reconnect \/ Tick

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ status \in [Jobs -> {"new"} \cup Live \cup Terminal]
  /\ cActive \in Jobs \cup {NoJob}
  /\ \A r \in running : r.j \in Jobs

OneWriter == Cardinality({r \in running : Auth(r)}) <= 1

OneUploader == Cardinality(running) <= 1

NoStranded ==
  \A j \in Jobs : status[j] \in Live =>
    (\E s \in sched : s.j = j) \/ (\E r \in running : r.j = j)

NoStarvedFail == ~starvedFail

Fifo == ~fifoBroken
====
