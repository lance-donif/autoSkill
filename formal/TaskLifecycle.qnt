module TaskLifecycle {
  var existsTask: bool
  var interval: bool
  var armed: bool
  var due: bool

  action init = all {
    existsTask' = false, interval' = false, armed' = false, due' = false
  }

  action step = any {
    all { not(existsTask), existsTask' = true, interval' = false, armed' = false, due' = false },
    all { not(existsTask), existsTask' = true, interval' = true, armed' = true, due' = true },
    all { existsTask, existsTask' = true, interval' = true, armed' = armed, due' = armed },
    all { interval, existsTask' = existsTask, interval' = interval, armed' = true, due' = true },
    // Pause or restore an exported snapshot.
    all { existsTask' = existsTask, interval' = interval, armed' = false, due' = false },
    all { existsTask, init },
    // Duplicate create, stale revision, invalid rule or missing target.
    all { existsTask' = existsTask, interval' = interval, armed' = armed, due' = due }
  }
  val consistent = and {
    interval implies existsTask,
    armed implies interval,
    due == armed
  }
}
