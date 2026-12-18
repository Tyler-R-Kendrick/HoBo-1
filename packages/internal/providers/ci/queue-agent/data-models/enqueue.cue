package queueagent

#Enqueue: #GithubEnqueueRequest

#GithubEnqueueRequest: {
	pullRequest: string & !=""
	head:        string & =~"^[a-f0-9]{40}$"
}
